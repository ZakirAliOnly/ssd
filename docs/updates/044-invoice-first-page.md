# Update 044 - Start invoice printing on page one

Apply the A5 page size from the document root when prepared invoice sheets are active. Reset dashboard flex layout and screen heights for printing. Account invoices use the shared print class only during printing so hidden invoices leave reports on A4.

Chromium regression check with the application styles and a simplified dashboard containing an empty leading element reproduced the blank first page before the fix. All three invoice wrappers printed one and two A5 sheets in order after the fix. An A4 report with a hidden account invoice stayed on one A4 page.
