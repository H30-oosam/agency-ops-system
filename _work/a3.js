/* ===== وحدة المبيعات + حقول الفريق الإضافية ===== */
function salesSheet_(){
  var ss=SpreadsheetApp.openById(DB_ID), sh=ss.getSheetByName('المبيعات');
  if(!sh){ sh=ss.insertSheet('المبيعات'); sh.getRange(1,1,1,8).setValues([['الكود','التاريخ','الموظف','العميل','الخدمة','القيمة','الحالة','ملاحظات']]); sh.setFrozenRows(1); }
  return sh;
}
function teamSheetX_(){ return SpreadsheetApp.openById(DB_ID).getSheetByName('الفريق'); }
function ensureTeamColsX_(){
  var sh=teamSheetX_(); if(!sh) return [];
  var last=sh.getLastColumn();
  var heads=sh.getRange(1,1,1,Math.max(last,10)).getValues()[0].map(function(h){return String(h||'').trim();});
  var add=['نوع','الكلية','المدينة','مغترب'].filter(function(h){return heads.indexOf(h)<0;});
  if(add.length){ sh.getRange(1,last+1,1,add.length).setValues([add]); heads=heads.concat(add); }
  return heads;
}
function teamExtraX_(){
  var heads=ensureTeamColsX_(), sh=teamSheetX_(), vals=sh.getDataRange().getValues(), out={};
  var iCode=heads.indexOf('الكود');
  for(var i=1;i<vals.length;i++){
    var code=String(vals[i][iCode]||''); if(!code) continue;
    var o={};
    for(var k=0;k<4;k++){ var h=['نوع','الكلية','المدينة','مغترب'][k], c=heads.indexOf(h); o[h]=c<0?'':String(vals[i][c]==null?'':vals[i][c]); }
    out[code]=o;
  }
  return out;
}
function apiTeam(token){
  require_(token);
  var ex=teamExtraX_();
  return table_('الفريق').map(function(r){
    var e=ex[String(r['الكود'])]||{};
    return {code:String(r['الكود']),name:String(r['الاسم']),title:String(r['المسمى']),dept:String(r['القسم']),
      email:String(r['البريد']),phone:String(r['الموبايل']),duties:String(r['المسؤوليات']),
      level:String(r['مستوى الصلاحية']),kpis:String(r['مؤشرات الأداء']),status:String(r['الحالة']),
      kind:(e['نوع']||''),college:(e['الكلية']||''),city:(e['المدينة']||''),expat:(e['مغترب']||'')};
  });
}
function teamExtraSaveX_(code,rec){
  var heads=ensureTeamColsX_(), sh=teamSheetX_(), vals=sh.getDataRange().getValues(), iCode=heads.indexOf('الكود');
  var map={'نوع':'kind','الكلية':'college','المدينة':'city','مغترب':'expat'};
  for(var i=1;i<vals.length;i++){
    if(String(vals[i][iCode])!==String(code)) continue;
    for(var h in map){ var c=heads.indexOf(h); if(c>=0 && rec[map[h]]!==undefined) sh.getRange(i+1,c+1).setValue(String(rec[map[h]]||'')); }
    return true;
  }
  return false;
}
function apiSaveTeam(token,rec){
  require_(token,['admin','manager']);
  rec=rec||{};
  var rows=table_('الفريق'), code=String(rec.code||'').trim();
  var payload={'الاسم':String(rec.name||'').trim(),'المسمى':String(rec.title||'').trim(),
    'القسم':String(rec.dept||'').trim(),'البريد':String(rec.email||'').trim(),
    'الموبايل':String(rec.phone||'').trim(),'المسؤوليات':String(rec.duties||'').trim(),
    'مستوى الصلاحية':String(rec.level||'').trim(),'مؤشرات الأداء':String(rec.kpis||'').trim(),
    'الحالة':String(rec.status||'نشط')};
  if(!payload['الاسم']) throw new Error('اكتب اسم العضو');
  var out=code;
  if(code){
    var found=false;
    for(var i=0;i<rows.length;i++){ if(String(rows[i]['الكود'])===code){ update_('الفريق',rows[i]['_row'],payload); found=true; break; } }
    if(!found) throw new Error('العضو مش موجود');
  } else { out=nextCode_('الفريق','الكود','TM-',2); payload['الكود']=out; append_('الفريق',payload); }
  try{ teamExtraSaveX_(out,rec); }catch(e){}
  return {ok:true,code:out};
}
try{ salesSheet_(); GENERIC_TABS['المبيعات']={key:'الكود',prefix:'SL-'}; }catch(e){}
