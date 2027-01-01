/* ===== مبيعات + حقول الفريق الإضافية (موديول) ===== */
function salesMap_(r){
  return {code:String(r['الكود']||''),date:String(r['التاريخ']||''),seller:String(r['الموظف']||''),
    client:String(r['العميل']||''),service:String(r['الخدمة']||''),amount:Number(r['القيمة']||0),
    status:String(r['الحالة']||''),notes:String(r['ملاحظات']||'')};
}
function apiSales(token){
  require_(token);
  var rows=sbFetch_('sales?select=*&order=id.asc','get')||[];
  return rows.map(salesMap_);
}
function apiSaveSale(token,rec){
  require_(token,['admin','manager']);
  rec=rec||{};
  var payload={'التاريخ':String(rec.date||''),'الموظف':String(rec.seller||''),'العميل':String(rec.client||''),
    'الخدمة':String(rec.service||''),'القيمة':Number(rec.amount||0),'الحالة':String(rec.status||'متفق عليها'),
    'ملاحظات':String(rec.notes||'')};
  if(!payload['العميل']) throw new Error('اختار العميل');
  if(rec.code){
    sbFetch_('sales?الكود=eq.'+encodeURIComponent(rec.code),'patch',payload,'return=minimal');
    return {ok:true,code:rec.code};
  }
  var code='SL-'+String(Date.now()).slice(-6);
  payload['الكود']=code;
  sbFetch_('sales','post',payload,'return=minimal');
  return {ok:true,code:code};
}
function apiDeleteSale(token,code){
  require_(token,['admin']);
  sbFetch_('sales?الكود=eq.'+encodeURIComponent(code),'delete',null,'return=minimal');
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
      kind:String(r['نوع']||''),college:String(r['الكلية']||''),city:String(r['المدينة']||''),expat:String(r['مغترب']||'')};
  });
}
function apiSaveTeam(token,rec){
  require_(token,['admin','manager']);
  rec=rec||{};
  var payload={'الاسم':String(rec.name||''),'المسمى':String(rec.title||''),'القسم':String(rec.dept||''),
    'البريد':String(rec.email||''),'الموبايل':String(rec.phone||''),'المسؤوليات':String(rec.duties||''),
    'مستوى الصلاحية':String(rec.level||''),'مؤشرات الأداء':String(rec.kpis||''),
    'الحالة':String(rec.status||'نشط'),'نوع':String(rec.kind||''),'الكلية':String(rec.college||''),
    'المدينة':String(rec.city||''),'مغترب':String(rec.expat||'')};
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
