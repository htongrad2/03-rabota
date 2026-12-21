'use strict';

const googleSync = (() => {
  const scopes=[
    'https://www.googleapis.com/auth/calendar.events.owned',
    'https://www.googleapis.com/auth/drive.file'
  ];
  const syncButton=document.querySelector('#google-sync');
  const syncStatus=document.querySelector('#sync-status');
  const dialog=document.querySelector('#restore-dialog');
  const restoreStatus=dialog.querySelector('[role=status]');
  const confirm=dialog.querySelector('#restore-confirm');
  const dateFormat=new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium',timeStyle:'short'});
  let app;
  let tokenClient;
  let session;
  let mode;
  let working=false;
  let requestConsent=false;
  let chooseAgain=false;
  let candidate;

  function status(text){
    const target=mode==='restore' ? restoreStatus : syncStatus;
    target.textContent=text;
    target.hidden=!text;
  }

  function workingState(active){
    working=active;
    syncButton.disabled=active;
    syncButton.setAttribute('aria-busy',String(active));
    dialog.querySelector('[data-close]').disabled=active;
    confirm.disabled=active;
  }

  function showRestore(){
    if(!dialog.open) dialog.showModal();
  }

  function errorMessage(error){
    if(error.status===401) return 'Сеанс Google закончился. Повтори действие.';
    if(error.status===403) return 'Google отклонил запрос. Проверь доступ к аккаунту или папке.';
    if(error.status===404) return 'Папка или копия на Google Диске не найдена.';
    if(error.status || error.name==='TimeoutError' || error instanceof TypeError){
      return 'Не удалось связаться с Google. Повтори действие.';
    }
    return error.message || 'Операцию не удалось завершить. Повтори действие.';
  }

  async function selectedFolder(){
    const saved=driveBackup.folderFor(session);
    if(saved && !chooseAgain) return saved;
    status('Выбери папку «03 РАБОТА» на Google Диске.');
    if(mode==='restore' && dialog.open) dialog.close();
    try {
      const folder=await driveBackup.chooseFolder(session);
      chooseAgain=false;
      return folder;
    } finally {
      if(mode==='restore') showRestore();
    }
  }

  async function saveToDrive(){
    const folder=await selectedFolder();
    try { return await driveBackup.save(session,folder); }
    catch(error){
      if(error.status===403 || error.status===404) chooseAgain=true;
      throw error;
    }
  }

  async function sync(){
    status('Синхронизирую Календарь и Google Диск…');
    const [calendar,drive]=await Promise.allSettled([calendarBackup.sync(session),saveToDrive()]);
    if(calendar.status==='fulfilled' && drive.status==='fulfilled'){
      status('Синхронизация завершена. Календарь «03 РАБОТА» обновлён, копия сохранена в папке «'+drive.value.folder+'».');
      return;
    }
    for(const result of [calendar,drive]){
      if(result.status==='rejected' && result.reason.status===401) session=null;
    }
    const calendarText=calendar.status==='fulfilled' ? 'Календарь обновлён.' : 'Календарь. '+errorMessage(calendar.reason);
    const driveText=drive.status==='fulfilled' ? 'Копия сохранена.' : 'Диск. '+errorMessage(drive.reason);
    status(calendarText+' '+driveText);
  }

  async function previewRestore(){
    const folder=await selectedFolder();
    status('Ищу последнюю копию…');
    const backup=await driveBackup.latest(session,folder);
    if(!backup){ status('В выбранной папке пока нет резервных копий.'); return; }
    const entries=driveBackup.missing(backup,app.records());
    if(!entries.events.length && !entries.notes.length){
      status('Все записи из последней копии уже есть в панели.');
      return;
    }
    candidate=backup;
    confirm.hidden=false;
    status('Копия от '+dateFormat.format(new Date(backup.createdAt))+'. Будут добавлены события — '+
      entries.events.length+', заметки — '+entries.notes.length+'.');
  }

  async function run(){
    try {
      if(mode==='restore') await previewRestore();
      else await sync();
    } catch(error){
      if(error.status===401) session=null;
      status(errorMessage(error));
    } finally {
      workingState(false);
    }
  }

  function preferredAccount(){
    const data=app.records();
    return data.calendar?.subject || data.driveFolder?.subject;
  }

  async function authorised(result){
    if(result.error || !result.access_token){
      status('Вход в Google прерван. Повтори действие.');
      workingState(false);
      return;
    }
    const granted=result.scope?.split(' ') || [];
    if(!scopes.every(scope=>granted.includes(scope))){
      requestConsent=true;
      status('Для синхронизации нужны разрешения Google Календаря и Google Диска. Повтори подключение.');
      workingState(false);
      return;
    }
    try {
      const response=await fetch('https://openidconnect.googleapis.com/v1/userinfo',{
        headers:{Authorization:'Bearer '+result.access_token},signal:AbortSignal.timeout(15000)
      });
      if(!response.ok) throw new Error('Не удалось определить аккаунт Google.');
      const account=await response.json();
      if(typeof account.sub!=='string' || !account.sub) throw new Error('Не удалось определить аккаунт Google.');
      const expected=preferredAccount();
      if(expected && account.sub!==expected){
        status('Выбран другой аккаунт. Используй аккаунт, который уже подключён к панели.');
        workingState(false);
        return;
      }
      const candidateSession={token:result.access_token,subject:account.sub,expiresAt:Date.now()+Number(result.expires_in)*1000};
      await calendarBackup.verifyAccess(candidateSession);
      requestConsent=false;
      session=candidateSession;
      await run();
    } catch(error){
      status(errorMessage(error));
      workingState(false);
    }
  }

  function start(nextMode){
    if(working) return;
    mode=nextMode;
    if(mode==='restore'){
      candidate=null;
      confirm.hidden=true;
      showRestore();
    }
    const expected=preferredAccount();
    if(session && session.expiresAt>Date.now()+30000 && (!expected || session.subject===expected)){
      workingState(true);
      void run();
      return;
    }
    if(!tokenClient){
      status('Подключение Google пока недоступно. Проверь сеть и обнови панель.');
      return;
    }
    workingState(true);
    status('Подключаю Google…');
    try {
      tokenClient.requestAccessToken({
        prompt:requestConsent?'consent':expected?'':'select_account',
        ...(expected ? {login_hint:expected} : {})
      });
    } catch(error){
      status(errorMessage(error));
      workingState(false);
    }
  }

  function setup(callbacks){
    app=callbacks;
    syncButton.addEventListener('click',()=>start('sync'));
    document.addEventListener('click',event=>{
      if(event.target.closest('[data-restore-backup]')) start('restore');
    });
    dialog.addEventListener('cancel',event=>{ if(working) event.preventDefault(); });
    confirm.addEventListener('click',async()=>{
      if(!candidate || working) return;
      workingState(true);
      try {
        const restored=await driveBackup.restore(candidate);
        candidate=null;
        confirm.hidden=true;
        app.render();
        status('Восстановлено. События — '+restored.events.length+', заметки — '+restored.notes.length+'.');
      } catch(error){
        status(errorMessage(error));
      } finally {
        workingState(false);
      }
    });
    const loader=document.createElement('script');
    loader.src='https://accounts.google.com/gsi/client';
    loader.async=true;
    loader.onload=()=>{
      tokenClient=google.accounts.oauth2.initTokenClient({
        client_id:googleCalendarClientId,scope:['openid',...scopes].join(' '),include_granted_scopes:false,
        callback:authorised,
        error_callback:()=>{ status('Вход в Google прерван. Повтори действие.'); workingState(false); }
      });
      if(syncStatus.textContent.startsWith('Подключение Google пока')) syncStatus.hidden=true;
    };
    document.head.append(loader);
  }

  return {setup};
})();
