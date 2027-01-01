const sql = `
create table if not exists sales (
  id bigserial primary key,
  code text,
  date text,
  seller text,
  client text,
  service text,
  list_price numeric default 0,
  discount_pct numeric default 0,
  cost numeric default 0,
  status text,
  notes text
);
alter table team add column if not exists kind text;
alter table team add column if not exists college text;
alter table team add column if not exists city text;
alter table team add column if not exists expat text;
select count(*) as team_rows from team;
`;
monaco.editor.getModels()[0].setValue(sql);
return {len: monaco.editor.getModels()[0].getValue().length, head: monaco.editor.getModels()[0].getValue().slice(0,60)};
