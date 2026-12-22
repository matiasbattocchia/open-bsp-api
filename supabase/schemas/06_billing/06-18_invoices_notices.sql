-- What the owners were told of an invoice that is theirs to pay
-- (billing.notify_due_invoices): that it is due, that it still is three days
-- before its last day, and that their organization moved to the free plan for
-- it. One row per notice and due date, so each is sent once, and the reminder
-- again when the date is moved. The insert is what sends the email: a trigger
-- hands the row to the notifications edge function. They follow the invoice
-- when it is replaced.
create table billing.invoices_notices (
  invoice_id uuid not null,
  kind text not null,
  due_on date not null,
  created_at timestamp with time zone default now() not null
);

alter table only billing.invoices_notices
add constraint invoices_notices_pkey
primary key (invoice_id, kind, due_on);

alter table only billing.invoices_notices
add constraint invoices_notices_invoice_id_fkey
foreign key (invoice_id)
references billing.invoices(id)
on delete cascade;

alter table only billing.invoices_notices
add constraint invoices_notices_kind_check
check (kind in ('due', 'reminder', 'moved'));
