-- جدول المبيعات + حقول الفريق الإضافية
create table if not exists sales (
  id bigserial primary key,
  "الكود" text,
  "التاريخ" text,
  "الموظف" text,
  "العميل" text,
  "الخدمة" text,
  "القيمة" numeric default 0,
  "الحالة" text,
  "ملاحظات" text
);
alter table team add column if not exists "نوع" text;
alter table team add column if not exists "الكلية" text;
alter table team add column if not exists "المدينة" text;
alter table team add column if not exists "مغترب" text;
select count(*) as team_rows from team;
