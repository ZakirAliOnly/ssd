import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { COOKIE_NAME, verifyToken } from "@/lib/auth";
import { canAccessPath } from "@/lib/moduleAccess";
import { roundQuantity } from "@/lib/inventory";
import { buildStockReport, type StockReportPurchase } from "@/lib/stockReport";
import { invoiceUnitRate } from "@/lib/invoicePricing";
import { invoiceLineRevenues } from "@/lib/invoiceReturns";

export async function GET(request: NextRequest) {
  const token = request.cookies.get(COOKIE_NAME)?.value;
  const auth = token ? await verifyToken(token) : null;
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await prisma.user.findUnique({ where: { id: auth.sub }, select: { role: true, modules: true, is_active: true } });
  if (!user?.is_active) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!canAccessPath(user, "/reports")) return NextResponse.json({ error: "Reports access required" }, { status: 403 });
  const from = request.nextUrl.searchParams.get("from") ?? "";
  const to = request.nextUrl.searchParams.get("to") ?? "";
  const product = request.nextUrl.searchParams.get("product") ?? "all";
  const category = request.nextUrl.searchParams.get("category") ?? "all";
  const validCategory = category === "all" || category === "uncategorized" || /^[0-9a-f-]{36}$/i.test(category);
  const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
  if (!validCategory || !validDate(from) || !validDate(to) || from > to || (product !== "all" && !/^[0-9a-f-]{36}$/i.test(product))) {
    return NextResponse.json({ error: "Select a valid date range and product." }, { status: 400 });
  }
  try {
    const { products, purchaseItems } = await prisma.$transaction(async tx => {
      const products = await tx.product.findMany({
        where: { is_active: true, ...(product === "all" ? {} : { id: product }),
          ...(category === "all" ? {} : { category_id: category === "uncategorized" ? null : category }) }, orderBy: { name: "asc" },
        include: { category: true,
          stock_batches: { include: { purchase_item: true, supplier_returns: { include: { supplier_return: { select: { return_date: true, reversed_at: true } } } }, allocations: { include: { invoice: { select: { invoice_date: true } }, returns: { include: { return_item: { include: { invoice_return: { select: { return_date: true, reversed_at: true } } } } } } } } } },
          invoice_items: { include: { invoice: { include: { items: true } } } },
          return_items: { include: { invoice_item: true, invoice_return: { select: { return_date: true, reversed_at: true } } } },
        },
      });
      const purchaseItems = await tx.purchaseOrderItem.findMany({
        where: {
          product_id: { in: products.map(p => p.id) },
          purchase_order: { order_date: { gte: new Date(from), lte: new Date(to) } },
        },
        select: { id: true, product_id: true, qty: true, unit: true, rate: true, amount: true,
          purchase_order: { select: { po_number: true, order_date: true, supplier_name: true } } },
        orderBy: [{ purchase_order: { order_date: "asc" } }, { purchase_order: { po_number: "asc" } }, { id: "asc" }],
      });
      return { products, purchaseItems };
    }, { isolationLevel: "RepeatableRead" });
    const purchasesByProduct = new Map<string, StockReportPurchase[]>();
    for (const item of purchaseItems) {
      if (!item.product_id) continue;
      const lines = purchasesByProduct.get(item.product_id) ?? [];
      lines.push({
        id: item.id, number: item.purchase_order.po_number, date: item.purchase_order.order_date.toISOString().slice(0, 10),
        supplier: item.purchase_order.supplier_name, qty: Number(item.qty), unit: item.unit,
        rate: Number(item.rate), amount: Number(item.amount),
      });
      purchasesByProduct.set(item.product_id, lines);
    }
    const rows = buildStockReport(products.map(p => ({
      id: p.id, code: p.code, name: p.name, description: p.description, category: p.category?.name ?? "Uncategorized",
      baseUnit: p.packaging_enabled ? p.base_unit : "Unit", packaging: { packaging_enabled: p.packaging_enabled, base_unit: p.base_unit, pieces_per_packet: p.pieces_per_packet, packets_per_box: p.packets_per_box },
      created_at: p.created_at.toISOString(), cost_price: Number(p.cost_price),
      batches: p.stock_batches.map(b => ({ received_date: b.received_date.toISOString().slice(0, 10),
        received_qty: Number(b.received_qty), remaining_qty: Number(b.remaining_qty),
        supplier_returns: b.supplier_returns.flatMap(r => [{ qty: Number(r.stock_removed_qty), date: r.supplier_return.return_date.toISOString().slice(0, 10) }, ...(r.supplier_return.reversed_at ? [{ qty: -Number(r.stock_removed_qty), date: r.supplier_return.reversed_at.toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" }) }] : [])]),
        allocations: b.allocations.map(a => ({ qty: Number(a.qty), date: a.invoice.invoice_date.toISOString().slice(0, 10),
          cost: b.unit_cost != null ? Number(b.unit_cost) : b.purchase_item && Number(b.purchase_item.qty) > 0 ? Number(b.purchase_item.amount) / (Number(b.purchase_item.qty) * Number(b.purchase_item.unit_factor)) : null,
          returns: a.returns.flatMap(r => [{ qty: Number(r.qty), date: r.return_item.invoice_return.return_date.toISOString().slice(0, 10) }, ...(r.return_item.invoice_return.reversed_at ? [{ qty: -Number(r.qty), date: r.return_item.invoice_return.reversed_at.toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" }) }] : [])]) })),
      })),
      purchases: purchasesByProduct.get(p.id),
      sales: p.invoice_items.flatMap(line => {
        if (!line.invoice) return [];
        const revenue = invoiceLineRevenues(line.invoice.items, line.invoice.discount_amount).get(line.id) ?? 0;
        return [{ date: line.invoice.invoice_date.toISOString().slice(0, 10), qty: roundQuantity(Number(line.qty) * Number(line.unit_factor)), displayQty: Number(line.qty), unit: line.unit,
          deducted: Number(line.stock_deducted_qty), revenue,
          lineId: line.id, invoiceId: line.invoice.id, invoiceNumber: line.invoice.invoice_number,
          customer: line.invoice.client_name, unitPrice: invoiceUnitRate(line), amount: Number(line.amount) }];
      }),
      returns: p.return_items.flatMap(line => [{ date: line.invoice_return.return_date.toISOString().slice(0, 10),
        qty: roundQuantity(Number(line.qty) * Number(line.invoice_item.unit_factor)), restored: Number(line.stock_restored_qty), revenue: Number(line.revenue) }, ...(line.invoice_return.reversed_at ? [{ date: line.invoice_return.reversed_at.toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" }), qty: -roundQuantity(Number(line.qty) * Number(line.invoice_item.unit_factor)), restored: -Number(line.stock_restored_qty), revenue: -Number(line.revenue) }] : [])]),
    })), from, to);
    return NextResponse.json({ rows }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Stock report failed", error);
    return NextResponse.json({ error: "Could not load stock report. Please try again." }, { status: 500 });
  }
}
