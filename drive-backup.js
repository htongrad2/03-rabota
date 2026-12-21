'use strict';

const driveBackup = (() => {
  const filesUrl = 'https://www.googleapis.com/drive/v3/files';
  const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files';
  const folderMime = 'application/vnd.google-apps.folder';
  const panel = '03-rabota';
  const folderName = '03 РАБОТА';
  const validId = id => typeof id==='string' && /^[a-zA-Z0-9_-]+$/.test(id);
  const localId = id => typeof id==='string' && /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{10,16})$/i.test(id);
  const validTime = time => typeof time==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
  let app;
  let pickerLoad;
  let pendingUpload;

  function validDate(key){
    if(typeof key!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
    const parsed=new Date(key+'T12:00:00Z');
    return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0,10)===key;
  }

  function recordError(){
    return new Error('В копии есть записи неподдерживаемого формата.');
  }

  function parseRule(rule){
    if(rule==null) return null;
    const {freq,days,preset,interval,monthMode,until,count}=rule;
    if(!['daily','weekly','monthly','yearly'].includes(freq) ||
      !['daily','weekly','monthly','yearly','weekdays','custom'].includes(preset) ||
      !Number.isInteger(interval) || interval<1 || interval>999 ||
      (days!=null && (!Array.isArray(days) || days.some(day=>!Number.isInteger(day) || day<0 || day>6))) ||
      (monthMode!=null && !['date','ordinal','last'].includes(monthMode)) ||
      (until!=null && !validDate(until)) ||
      (count!=null && (!Number.isInteger(count) || count<1 || count>730))) throw recordError();
    if(preset==='weekdays') return {preset,freq,interval,days:[0,1,2,3,4]};
    if(preset!=='custom') return {preset,freq,interval,monthMode:'ordinal'};
    return {preset,freq,interval,days:days ? [...new Set(days)].sort() : [],monthMode,until,count};
  }

  function parseNote(note){
    if(!note || !localId(note.id) || typeof note.title!=='string' || typeof note.body!=='string') throw recordError();
    return {id:note.id,title:note.title,body:note.body,updated:Number.isFinite(note.updated)?note.updated:0};
  }

  function parseEvent(event){
    if(!event || !localId(event.id) || typeof event.title!=='string' ||
      !validDate(event.date) || !validDate(event.endDate) || event.endDate<event.date ||
      (!(event.allDay===true) && (!validTime(event.start) || !validTime(event.end) ||
      (event.date===event.endDate && event.end<=event.start)))) throw recordError();
    const rule=parseRule(event.rule);
    const allDay=event.allDay===true;
    const value={id:event.id,title:event.title,date:event.date,endDate:event.endDate,
      allDay,start:allDay?'':event.start,end:allDay?'':event.end,rule,
      updated:Number.isFinite(event.updated)?event.updated:0};
    if(rule && Array.isArray(event.excluded)) value.excluded=event.excluded.filter(validDate);
    if(Number.isInteger(event.reminder) && event.reminder>=0 && event.reminder<=40320) value.reminder=event.reminder;
    if(typeof event.timeZone==='string' && /^[A-Za-z0-9_+/-]+$/.test(event.timeZone)) value.timeZone=event.timeZone;
    if(localId(event.restoredFrom)) value.restoredFrom=event.restoredFrom;
    return value;
  }

  function snapshot(records){
    return {schemaVersion:1,panel,createdAt:new Date().toISOString(),
      events:records.events.map(parseEvent),notes:records.notes.map(parseNote)};
  }

  function parseSnapshot(data){
    if(data?.schemaVersion!==1 || data.panel!==panel ||
      !Number.isFinite(Date.parse(data.createdAt)) || !Array.isArray(data.events) || !Array.isArray(data.notes)){
      throw new Error('Этот файл нельзя восстановить в панели РАБОТА.');
    }
    return {createdAt:data.createdAt,events:data.events.map(parseEvent),notes:data.notes.map(parseNote)};
  }

  function collectMissing(current, saved){
    const present = new Set(current.flatMap(entry=>[entry.id,entry.restoredFrom].filter(Boolean)));
    return saved.filter(entry=>{
      const ids=[entry.id,entry.restoredFrom].filter(Boolean);
      if(ids.some(id=>present.has(id))) return false;
      for(const id of ids) present.add(id);
      return true;
    });
  }

  function missing(backup,records){
    return {events:collectMissing(records.events,backup.events),notes:collectMissing(records.notes,backup.notes)};
  }

  function folderFor(session){
    const folder=app.records().driveFolder;
    return folder?.subject===session.subject && folder.name===folderName && validId(folder.id) ? folder : null;
  }

  function withQuery(url,query){
    return url+'?'+new URLSearchParams(query);
  }

  async function fetchGoogle(session,url,options={}){
    const response=await fetch(url,{
      ...options,
      headers:{Authorization:'Bearer '+session.token,...options.headers},
      signal:AbortSignal.timeout(20000)
    });
    if(!response.ok){
      const error=new Error();
      error.status=response.status;
      throw error;
    }
    return response.json();
  }

  function loadPicker(){
    if(pickerLoad) return pickerLoad;
    pickerLoad=new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      const failed=()=>{
        script.remove();
        reject(new Error('Не удалось загрузить окно выбора папки.'));
      };
      script.src='https://apis.google.com/js/api.js';
      script.async=true;
      script.onload=()=>gapi.load('picker',{callback:resolve,onerror:failed,timeout:15000,ontimeout:failed});
      script.onerror=failed;
      document.head.append(script);
    }).catch(error=>{
      pickerLoad=null;
      throw error;
    });
    return pickerLoad;
  }

  async function chooseFolder(session){
    await loadPicker();
    const picker=google.picker;
    const view=new picker.DocsView(picker.ViewId.FOLDERS)
      .setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes(folderMime);
    const id=await new Promise((resolve,reject)=>{
      const chooser=new picker.PickerBuilder().addView(view)
        .setOAuthToken(session.token).setDeveloperKey(googleDrivePickerKey).setAppId(googleCloudProjectNumber)
        .setOrigin(location.origin).setLocale('ru').setTitle('Папка для резервных копий')
        .setCallback(result=>{
          const action=result[picker.Response.ACTION];
          if(action===picker.Action.CANCEL) resolve(null);
          if(action===picker.Action.PICKED) resolve(result[picker.Response.DOCUMENTS]?.[0]?.[picker.Document.ID]);
          if(action==='error') reject(new Error('Google Picker не смог открыть папки.'));
        }).build();
      chooser.setVisible(true);
    });
    if(id===null) throw new Error('Папка для копии не выбрана.');
    if(!validId(id)) throw new Error('Google Диск не вернул выбранную папку.');
    const folder=await fetchGoogle(session,withQuery(filesUrl+'/'+encodeURIComponent(id),{
      fields:'id,name,mimeType,capabilities(canAddChildren)',supportsAllDrives:'true'
    }));
    if(folder.name!==folderName){
      throw new Error('Для резервной копии выбери папку «'+folderName+'».');
    }
    if(folder.mimeType!==folderMime || !folder.capabilities?.canAddChildren){
      throw new Error('Выбери папку, в которую можно добавлять файлы.');
    }
    const selected={id:folder.id,name:folder.name,subject:session.subject};
    await app.write(records=>{records.driveFolder=selected;});
    pendingUpload=null;
    return selected;
  }

  async function prepareUpload(session,folder,copy){
    const generated=await fetchGoogle(session,withQuery(filesUrl+'/generateIds',{count:'1',space:'drive'}));
    const id=generated.ids?.[0];
    if(!validId(id)) throw new Error('Google Диск не выдал идентификатор копии.');
    const time=copy.createdAt.replaceAll(':','-').slice(0,19);
    const name='РАБОТА — резервная копия '+time+'Z.json';
    const boundary='backup_'+crypto.randomUUID();
    const metadata={id,name,parents:[folder.id],mimeType:'application/json',appProperties:{panel}};
    const body='--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(metadata)+
      '\r\n--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(copy)+'\r\n--'+boundary+'--\r\n';
    return {id,folderId:folder.id,subject:session.subject,body,boundary,copy};
  }

  async function upload(session,folder){
    const {id,body,boundary}=pendingUpload;
    try {
      await fetchGoogle(session,withQuery(uploadUrl,{uploadType:'multipart',supportsAllDrives:'true',fields:'id'}),{
        method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body
      });
    } catch(error){
      if(error.status!==409) throw error;
      const existing=await fetchGoogle(session,withQuery(filesUrl+'/'+id,{fields:'id,parents,appProperties',supportsAllDrives:'true'}));
      if(!existing.parents?.includes(folder.id) || existing.appProperties?.panel!==panel) throw error;
    }
  }

  async function save(session,folder){
    const copy=snapshot(app.records());
    if(pendingUpload?.folderId===folder.id && pendingUpload.subject===session.subject){
      const previous=pendingUpload.copy;
      await upload(session,folder);
      pendingUpload=null;
      if(JSON.stringify(previous.events)===JSON.stringify(copy.events) && JSON.stringify(previous.notes)===JSON.stringify(copy.notes)){
        return {folder:folder.name};
      }
    }
    pendingUpload=await prepareUpload(session,folder,copy);
    await upload(session,folder);
    pendingUpload=null;
    return {folder:folder.name};
  }

  async function latest(session,folder){
    if(!validId(folder.id)) throw new Error('Выбери папку на Google Диске заново.');
    const query={
      q:"'"+folder.id+"' in parents and trashed=false and mimeType='application/json' and appProperties has { key='panel' and value='"+panel+"' }",
      orderBy:'createdTime desc',fields:'nextPageToken,files(id)',pageSize:'1',
      includeItemsFromAllDrives:'true',supportsAllDrives:'true'
    };
    let latest;
    do {
      const page=await fetchGoogle(session,withQuery(filesUrl,query));
      latest=page.files?.[0];
      if(!page.nextPageToken || latest) break;
      query.pageToken=page.nextPageToken;
    } while(!latest);
    if(!latest) return null;
    const data=await fetchGoogle(session,withQuery(filesUrl+'/'+encodeURIComponent(latest.id),{alt:'media',supportsAllDrives:'true'}));
    return parseSnapshot(data);
  }

  async function restore(backup){
    const additions=await app.write(records=>{
      const list=missing(backup,records);
      for(const item of list.events){
        // A deleted Calendar entry may reserve its remote ID permanently.
        if(records.calendar?.removed?.[item.id]){
          records.events.push({...item,id:crypto.randomUUID(),restoredFrom:item.restoredFrom || item.id});
        } else {
          records.events.push(item);
        }
      }
      records.notes.push(...list.notes);
      return list;
    });
    return additions;
  }

  return {setup(callbacks){ app=callbacks; },folderFor,chooseFolder,save,latest,restore,missing};
})();
