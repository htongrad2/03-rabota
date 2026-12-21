'use strict';

const calendarBackup = (() => {
  const eventsUrl = 'https://www.googleapis.com/calendar/v3/calendars/'+encodeURIComponent(googleCalendarTargetId)+'/events';
  const weekdays = ['MO','TU','WE','TH','FR','SA','SU'];
  let app;

  function signature(event) {
    return JSON.stringify(event);
  }

  function googleId(id) {
    return 'rabota03' + id.replaceAll('-','').toLowerCase();
  }

  function eventBody(event) {
    const {day,daysBetween,shift,weekday,dates}=app;
    const first = event.rule ? dates(event,'9999-12-31').next().value : event.date;
    const end = shift(first,daysBetween(event.endDate,event.date));
    const timeZone = event.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const start = event.allDay ? {date:first} : {dateTime:first+'T'+event.start+':00',timeZone};
    const finish = event.allDay ? {date:shift(end,1)} : {dateTime:end+'T'+event.end+':00',timeZone};
    const body = {
      summary:event.title,
      start,
      end:finish,
      visibility:'private',
      reminders:{
        useDefault:false,
        overrides:Number.isInteger(event.reminder)
          ? [{method:'popup',minutes:event.reminder}] : []
      },
      extendedProperties:{private:{rabota03Id:event.id}}
    };
    if (!event.rule) return body;

    const rule = event.rule;
    const parts = ['FREQ='+rule.freq.toUpperCase(), 'INTERVAL='+rule.interval];
    if(rule.freq==='weekly'){
      const selected=rule.days?.length ? rule.days : [weekday(event.date)];
      parts.push('WKST=MO','BYDAY='+selected.map(index=>weekdays[index]).join(','));
    }
    if(rule.freq==='monthly' && ['last','ordinal'].includes(rule.monthMode)){
      const ordinal = rule.monthMode==='last' ? -1 : Math.ceil(day(event.date)/7);
      parts.push('BYDAY='+ordinal+weekdays[weekday(event.date)]);
    }
    // Counting the local dates preserves the selected end day across daylight saving changes.
    const count = rule.until ? [...dates(event,rule.until)].length : rule.count || 730;
    parts.push('COUNT='+count);
    body.recurrence = ['RRULE:'+parts.join(';')];
    const excluded=event.excluded?.length
      ? [...dates(event,rule.until || '9999-12-31')].filter(key=>event.excluded.includes(key)) : [];
    if(excluded.length){
      const exclude = excluded.map(key=>{
        const date=key.replaceAll('-','');
        return event.allDay ? date : date+'T'+event.start.replace(':','')+'00';
      });
      const type = event.allDay ? ';VALUE=DATE' : ';TZID='+timeZone;
      body.recurrence.push('EXDATE'+type+':'+exclude.join(','));
    }
    return body;
  }

  async function request(url,token,{method='GET',body}={}){
    const headers = {Authorization:'Bearer '+token};
    if(body) headers['Content-Type']='application/json';
    return fetch(url,{
      method,headers,
      body:body ? JSON.stringify(body) : undefined,
      signal:AbortSignal.timeout(15000)
    });
  }

  function requireSuccess(response) {
    if(response.ok) return;
    const error=new Error('Google Calendar request failed');
    error.status=response.status;
    throw error;
  }

  async function putEvent(event,token,previous) {
    const id = googleId(event.id);
    const url = eventsUrl+'/'+encodeURIComponent(id);
    const body = eventBody(event);
    const insert=()=>request(eventsUrl,token,{method:'POST',body:{...body,id}});
    const update=()=>request(url,token,{method:'PUT',body});
    let result=previous ? await update() : await insert();
    if(previous && (result.status===404 || result.status===410)) result=await insert();
    else if(!previous && result.status===409) result=await update();
    requireSuccess(result);
  }

  async function removeEvent(id,token) {
    const result=await request(eventsUrl+'/'+encodeURIComponent(googleId(id)),token,{method:'DELETE'});
    if(result.status!==404 && result.status!==410) requireSuccess(result);
  }

  function queued(snapshot) {
    const known=snapshot.calendar.known;
    const current=new Set(snapshot.events.map(event=>event.id));
    const edits=snapshot.events
      .filter(event=>known[event.id]!==signature(event))
      .map(event=>({id:event.id,event,previous:typeof known[event.id]==='string'}));
    const removed=Object.keys(known).filter(id=>!current.has(id)).map(id=>({id}));
    return [...removed,...edits];
  }

  async function verifyAccess(session) {
    const response=await request(eventsUrl+'?maxResults=1&fields=accessRole',session.token);
    if(response.status===403 || response.status===404){
      throw new Error('Выбери Google-аккаунт, которому принадлежит календарь «03 РАБОТА».');
    }
    requireSuccess(response);
    if((await response.json()).accessRole!=='owner'){
      throw new Error('Для синхронизации нужен аккаунт владельца календаря «03 РАБОТА».');
    }
  }

  async function sync(session) {
    const run=async()=>{
      let count=0;
      while(true){
        const changes=await app.write(records=>{
          if(records.calendar && records.calendar.subject!==session.subject){
            throw new Error('Для Календаря выбран другой аккаунт.');
          }
          records.calendar ||= {subject:session.subject,known:{}};
          const queuedChanges=queued(records);
          // Keep the ID of an attempted insert and retire deleted Calendar IDs.
          for(const change of queuedChanges){
            if(!change.event){
              records.calendar.removed ||= {};
              records.calendar.removed[change.id]=true;
            } else if(!Object.hasOwn(records.calendar.known,change.id)){
              records.calendar.known[change.id]=null;
            }
          }
          return queuedChanges;
        });
        if(!changes.length) return count;
        for(const {id,event,previous} of changes){
          if(event) await putEvent(event,session.token,previous);
          else await removeEvent(id,session.token);
          await app.write(records=>{
            if(event) records.calendar.known[id]=signature(event);
            else delete records.calendar.known[id];
          });
          count++;
        }
      }
    };
    return navigator.locks ? navigator.locks.request('rabota-03-calendar-backup',run) : run();
  }

  return {setup(callbacks){ app=callbacks; },sync,verifyAccess};
})();
