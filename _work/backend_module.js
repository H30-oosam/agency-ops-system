/* ===== مبيعات (بخصم وتكلفة وربح) + حقول الفريق الإضافية ===== */
function salesMap_(r){
  return {code:String(r.code||''),date:String(r.date||''),seller:String(r.seller||''),
    client:String(r.client||''),service:String(r.service||''),
    listPrice:Number(r.list_price||0),discountPct:Number(r.discount_pct||0),cost:Number(r.cost||0),
    status:String(r.status||''),notes:String(r.notes||'')};
}
function apiSales(token){
  require_(token);
  var rows=sbFetch_('sales?select=*&order=id.asc','get')||[];
  return rows.map(salesMap_);
}
function apiSaveSale(token,rec){
  require_(token,['admin','manager']);
  rec=rec||{};
  var payload={date:String(rec.date||''),seller:String(rec.seller||''),client:String(rec.client||''),
    service:String(rec.service||''),list_price:Number(rec.listPrice||0),
    discount_pct:Number(rec.discountPct||0),cost:Number(rec.cost||0),
    status:String(rec.status||'متفق عليها'),notes:String(rec.notes||'')};
  if(!payload.client) throw new Error('اختار العميل');
  if(rec.code){
    sbFetch_('sales?code=eq.'+encodeURIComponent(rec.code),'patch',payload,'return=minimal');
    return {ok:true,code:rec.code};
  }
  var code='SL-'+String(Date.now()).slice(-6);
  payload.code=code;
  sbFetch_('sales','post',payload,'return=minimal');
  return {ok:true,code:code};
}
function apiDeleteSale(token,code){
  require_(token,['admin']);
  sbFetch_('sales?code=eq.'+encodeURIComponent(code),'delete',null,'return=minimal');
  return {ok:true};
}
function apiTeam(token){
  require_(token);
  var rows=sbFetch_('team?select=*&order=id.asc','get')||[];
  return rows.map(function(r){
    return {code:String(r['الكود']||''),name:String(r['الاسم']||''),title:String(r['المسمى']||''),
      dept:String(r['القسم']||''),email:String(r['البريد']||''),phone:String(r['الموبايل']||''),
      duties:String(r['المسؤوليات']||''),level:String(r['مستوى الصلاحية']||''),
      kpis:String(r['مؤشرات الأداء']||''),status:String(r['الحالة']||''),
      kind:String(r.kind||''),college:String(r.college||''),city:String(r.city||''),expat:String(r.expat||'')};
  });
}
function apiSaveTeam(token,rec){
  require_(token,['admin','manager']);
  rec=rec||{};
  var payload={'الاسم':String(rec.name||''),'المسمى':String(rec.title||''),'القسم':String(rec.dept||''),
    'البريد':String(rec.email||''),'الموبايل':String(rec.phone||''),'المسؤوليات':String(rec.duties||''),
    'مستوى الصلاحية':String(rec.level||''),'مؤشرات الأداء':String(rec.kpis||''),
    'الحالة':String(rec.status||'نشط'),
    kind:String(rec.kind||''),college:String(rec.college||''),city:String(rec.city||''),expat:String(rec.expat||'')};
  if(!payload['الاسم']) throw new Error('اكتب اسم العضو');
  if(rec.code){
    sbFetch_('team?الكود=eq.'+encodeURIComponent(rec.code),'patch',payload,'return=minimal');
    return {ok:true,code:rec.code};
  }
  var code='TM-'+String(Date.now()).slice(-4);
  payload['الكود']=code;
  sbFetch_('team','post',payload,'return=minimal');
  return {ok:true,code:code};
}
var __prevDoPost = doPost;
doPost = function(e){
  try{
    var req=JSON.parse(e.postData.contents), fn=String(req.fn||''), args=req.args||[];
    var mine={apiSales:apiSales,apiSaveSale:apiSaveSale,apiDeleteSale:apiDeleteSale};
    if(mine[fn]){
      try{ return out_(mine[fn].apply(null,args)); }catch(err){ return out_({error:String(err&&err.message?err.message:err)}); }
    }
  }catch(x){}
  return __prevDoPost(e);
};
