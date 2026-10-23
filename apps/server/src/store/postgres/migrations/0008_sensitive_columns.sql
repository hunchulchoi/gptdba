-- GPTWEB-29: team decisions about sensitive columns live on the column overlay (docs/decisions/gptweb-29-sensitive-columns.md §2).
-- The decision is the single truth; personal_info stays as a mirror of "confirmed".
alter table column_overlays
  add column sensitive_status text check (sensitive_status in ('confirmed', 'dismissed')),
  add column sensitive_category text check (sensitive_category in (
    'resident_id', 'phone', 'email', 'bank_account', 'card_number', 'address', 'birth_date', 'passport',
    'driver_license', 'person_name', 'credential', 'ip_address', 'location', 'other')),
  add column sensitive_decided_by uuid references users on delete set null,
  add column sensitive_decided_at timestamptz,
  add constraint column_overlays_sensitive_pair check ((sensitive_status is null) = (sensitive_category is null));

update column_overlays
   set sensitive_status = 'confirmed', sensitive_category = 'other', sensitive_decided_by = updated_by, sensitive_decided_at = updated_at
 where personal_info;
