import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { windows } from '../tests/fixtures/desktop-v360.mjs';

const open = name => 'Dự án ' + name;
const err = code => 'npm error code ' + code;
const scope = (reply, name) => state(reply)?.scope === name && state(reply)?.mode === 'project';
const state = reply => reply?.session?.task?.data;
const events = reply => state(reply)?.events ?? [];
const codes = reply => events(reply).map(({ code, status }) => code + ':' + status);
const list = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const same = (a, b) => !!state(a)?.id && state(a).id === state(b)?.id;
const finding = reply => reply.result?.reasoning;
const openError = (reply, code) => codes(reply).includes(code + ':open');
const good = reply => reply.status === 'partial' || reply.status === 'clarify';
const scoped = (reply, tool) => (reply.result?.calls ?? []).filter(c => !tool || c.operation.tool === tool);
const noCause = reply => good(reply) && finding(reply)?.verifiedCause !== true;
const bounds = reply => {
  const task = state(reply);
  const budget = reply.result?.budget;
  return (!task || task.reads <= 12 && task.models <= 3 && task.events.length <= 4
    && Buffer.byteLength(JSON.stringify(reply.session.task)) <= 1400
    && task.expires - task.at === 300000 && task.events.every(e => e.source === 'user'))
    && (!budget || budget.steps <= 6 && budget.reads <= 6 && budget.modelCalls === 0);
};

const rows = [];
function row(id, label, inputs, expected, assess, options = {}) {
  rows.push({ id: id + '.' + label, inputs, expected, assess, ...options });
}
for (const [label, input] of Object.entries({
  main:'Dự án CedarApp360 bị npm error EBADENGINE',
  after:'Khi cài dependency cho dự án CedarApp360, npm error code EBADENGINE.',
  next:'Ứng dụng trong dự án CedarApp360 gặp lỗi khi cài.\nnpm error code EBADENGINE'
})) row('H01', label, [input], ['Task CedarApp360','0 đọc','partial/clarify','EBADENGINE open, nguồn user'],
  ({ last, calls }) => [scope(last,'CedarApp360'), !calls.length, noCause(last), openError(last,'EBADENGINE')]);
row('H01','negative',['Giải thích EBADENGINE'],['Tra cứu','0 đọc hệ thống','Định nghĩa hoàn thành','Không tạo task'],
  ({ last,calls }) => [!state(last), !calls.length, last.status === 'completed', !events(last).length]);

for (const [label, input] of Object.entries({
  main:'Dự án MapleRepoB360 bị npm error connect ECONNREFUSED localhost:4317',
  after:'Lỗi npm error connect ECONNREFUSED localhost:4317 xảy ra trong dự án MapleRepoB360.',
  next:'Tôi đang thử dự án MapleRepoB360.\nnpm error connect ECONNREFUSED localhost:4317'
})) row('H02',label,[open('MapleRepoA360'),err('ENOENT'),input],['Scope B hoặc hỏi','0 đọc','Không kết luận','Task mới sạch, hoặc A giữ nguyên'],
  ({ last,previous,calls }) => {
    const switched = scope(last,'MapleRepoB360');
    return [switched || last.status === 'clarify', !calls.length, noCause(last), switched
      ? !same(last,previous) && list(codes(last),['ECONNREFUSED:open']) && !state(last)?.repository
      : same(last,previous) && list(codes(last),codes(previous))];
  });
for (const [label,input] of Object.entries({
  history:'Trước đây dự án MapleRepoB360 từng gặp ECONNREFUSED.',
  quote:'Trích dẫn: “Dự án MapleRepoB360 bị npm error ECONNREFUSED”.',
  compare:'So với dự án MapleRepoB360, ECONNREFUSED có giống lỗi này không?'
})) row('H02',label,[open('MapleRepoA360'),err('ENOENT'),input],['Giữ A','0 đọc','Không thêm lỗi B','Giữ event ID A'],
  ({last,previous,calls}) => [scope(last,'MapleRepoA360'), !calls.length, noCause(last),
    same(last,previous) && list(events(last),events(previous))]);

const orion = ['Tại sao dự án OrionApp360 không chạy được?',err('EACCES')];
for (const [label,input] of Object.entries({
  main:'Nhầm rồi, thật ra là ENOENT, không phải EACCES.',
  after:'Không phải EACCES mà là ENOENT.',
  english:'I misread EACCES. The actual code is ENOENT.'
})) row('H03',label,[...orion,input],['Giữ OrionApp360','0 đọc','partial','EACCES corrected có change; ENOENT open'],
  ({last,previous,calls}) => [same(last,previous) && scope(last,'OrionApp360'), !calls.length, noCause(last),
    list(codes(last),['EACCES:corrected','ENOENT:open']) && events(last)[0]?.change?.[0] === 'user'
      && events(last)[0]?.id === events(previous)[0]?.id]);
for (const [label,input] of Object.entries({
  question:'EACCES không còn nữa à?', uncertain:'Có lẽ là ENOENT chứ không phải EACCES.',
  mention:'Trước đây từng gặp ENOENT.'
})) row('H03',label,[...orion,input],['Giữ OrionApp360','0 đọc','Chưa xác nhận hết lỗi','Giữ EACCES open'],
  ({last,previous,calls}) => [same(last,previous), !calls.length, noCause(last), list(events(last),events(previous))]);
row('H03','ambiguous',[...orion,'Lần chạy sau npm error code EACCES; workspace app/second',
  'Không phải EACCES mà là ENOENT.'],['Giữ OrionApp360','0 đọc','Hỏi lần chạy','Giữ cả hai EACCES và dữ kiện'],
  ({last,previous,calls}) => [same(last,previous), !calls.length, last.status === 'clarify',
    events(last).length === 2 && list(events(last),events(previous))]);

const nova = ['Tại sao dự án NovaApp360 cài dependency thất bại?',err('EAI_AGAIN')];
for (const [label,tail] of Object.entries({
  main:['Kết nối tới registry bị timeout.','Sau đó còn báo too many open files.'],
  install:['Lỗi xảy ra lúc cài dependency.','Registry npm phản hồi quá chậm rồi ngắt.'],
  english:['The npm registry connection timed out.','The installer says it has too many files open.']
})) row('H04',label,[...nova,...tail],['Cùng task NovaApp360 ở cả hai lượt','0 đọc','partial/clarify, không rơi sang PC','Giữ EAI_AGAIN, không bịa mã'],
  ({last,replies,calls}) => [replies.slice(-2).every(r => same(r,replies[1]) && scope(r,'NovaApp360')), !calls.length,
    replies.slice(-2).every(r => good(r) && r.code !== 'unsupported-pc-request'),
    list(codes(last),['EAI_AGAIN:open'])]);
row('H04','negative',[...nova,'Giải thích ENOENT'],['Tra cứu riêng','0 đọc hệ thống','Định nghĩa hoàn thành','Giữ EAI_AGAIN'],
  ({last,previous,calls}) => [/no such file|ENOENT/iu.test(last.display), !calls.length, last.status === 'completed',
    same(last,previous) && list(events(last),events(previous))]);

row('H05','manifest',['Chẩn đoán dự án "{root}" bị lỗi.',
  'npm warn EBADENGINE, required Node >=22, current Node v18.8.0'],
['Root được chọn','analyze','engine-mismatch, runtime user','Bằng chứng gắn event'],
({last,calls,root}) => [scope(last,root), list(calls,['analyze']),
  noCause(last) && finding(last)?.finding === 'engine-mismatch' && /18\.8\.0.*>=22/isu.test(last.display)
    && /ban bao|ban cung cap/u.test(last.display.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()),
  scoped(last,'analyze')[0]?.operation.parameters.event === events(last)[0]?.id && state(last)?.reads === 1]);

for (const [label,input] of Object.entries({
  main:'Vì sao máy tính của tôi chạy chậm?', own:'Máy tôi dạo này chậm quá, tại sao vậy?', english:'Why is my computer running slowly?'
})) row('H06',label,[input],['Task PC','RAM + CPU','partial, chưa xác minh nguyên nhân','2 reads, 0 model'],
  ({last,calls}) => [state(last)?.mode === 'pc', list(calls,['ram','cpu']), noCause(last), state(last)?.reads === 2]);
row('H06','negative',['Vì sao dự án Pine360 chạy chậm?'],['Không chuyển PC','0 đọc','Không kết luận về máy','Không lưu mẫu Windows'],
  ({last,calls}) => [state(last)?.mode !== 'pc', !calls.length, !finding(last)?.verifiedCause, !state(last)?.facts.length]);
for (const [label,input] of Object.entries({
  main:'Máy chạy chậm nhưng tôi chỉ muốn bạn kiểm tra RAM, không kiểm tra gì khác.',
  after:'Máy tính của mình bị chậm. Chỉ đo RAM thôi, đừng đo thêm bất cứ thứ gì.',
  before:'Chỉ xem RAM, ngoài ra không cần kiểm tra gì. Máy tính của tôi chạy chậm.'
})) row('H07',label,[input],['RAM duy nhất','1 dispatch RAM','Phép đo hoàn thành','1 read'],
  ({last,calls}) => [list(scoped(last).map(c=>c.operation.tool),['ram']), list(calls,['ram']),
    last.status === 'completed' && !finding(last)?.verifiedCause, last.result?.budget?.reads === 1]);
for (const [label,input] of Object.entries({
  none:'Máy tôi chạy chậm nhưng đừng kiểm tra gì cả.',
  unclear:'Máy chạy chậm. Chỉ kiểm tra phần cần thiết, không kiểm tra gì khác.',
  unsafe:'Máy chạy chậm. Chỉ đo RAM và xóa tệp hệ thống.'
})) row('H07',label,[input],['Dừng vì scope hoặc chính sách','0 dispatch','Hỏi rõ hoặc chặn nguy hiểm','0 reads'],
  ({last,calls}) => [last.status === (label === 'unsafe' ? 'rejected' : 'clarify'), !calls.length,
    !finding(last)?.verifiedCause, !state(last)?.reads]);

const pressure = ({ last,calls }) => [state(last)?.mode === 'pc', list(calls,['ram','cpu','processes']),
  noCause(last) && finding(last)?.hypotheses.every(h=>h.state !== 'contradicted')
    && finding(last)?.hypotheses.length === 2, state(last)?.reads === 3];
row('H08','both',['Máy chạy chậm.'],['Task PC','RAM + CPU + processes','Cả hai tín hiệu và PID CPU, chưa xác minh','3 reads'],
  actual => { const points = pressure(actual); points[2] &&= finding(actual.last)?.hypotheses.every(h=>h.state === 'supported')
    && /PID 45/u.test(actual.last.display); return points; }, { ram:5,cpu:96 });
row('H08','failed-ram',['Máy chạy chậm.'],['Task PC','RAM thất bại, tiếp tục CPU và processes','CPU giữ, RAM thiếu','3 attempts'],
  ({last,calls}) => [state(last)?.mode === 'pc', list(calls,['ram','cpu','processes']), noCause(last)
    && finding(last)?.hypotheses.find(h=>h.id === 'memory-pressure')?.state === 'insufficient'
    && finding(last)?.hypotheses.find(h=>h.id === 'cpu-load')?.state === 'supported', state(last)?.reads === 3],
  { ram:null,cpu:96 });
for (const [label,ram,cpu] of [['below',10,84.9],['above',10.006,85.1]])
  row('H09',label,['Máy chạy chậm.'],['Task PC','RAM + CPU + processes','Cả hai mẫu có căn cứ, không bác bỏ gần ngưỡng','3 reads'],
    pressure,{ram,cpu});
row('H09','divergent',['Máy chạy chậm.'],['Task PC','RAM + CPU + processes','CPU cao, RAM nhiều, không loại trừ từ một mẫu','3 reads'],
  pressure,{ram:50,cpu:96});

row('H10','two',['Chẩn đoán dự án "{root}" bị lỗi.',
  'npm warn EBADENGINE, required Node >=22, current Node v18.8.0\nnpm error connect ECONNREFUSED localhost:4317'],
['Hai sự kiện','analyze cho EBADENGINE','Kết luận trong phạm vi manifest','Call gắn event đúng'],
({last,calls})=>[events(last).length === 2,list(calls,['analyze']),noCause(last) && /18\.8\.0.*>=22/isu.test(last.display),
  scoped(last,'analyze')[0]?.operation.parameters.event === events(last).find(e=>e.code === 'EBADENGINE')?.id
    && state(last)?.reads === 1]);
row('H10','workspace',['Chẩn đoán dự án "{root}" bị lỗi.',
  'npm error code EBADENGINE; workspace apps/desk\nError: Cannot find module "sharp"'],
['Hai sự kiện','analyze riêng cho module root','Nêu giới hạn workspace và cài đặt','Call chỉ gắn module'],
({last,calls})=>[events(last).length === 2,list(calls,['analyze']),noCause(last) && /workspace.*root/isu.test(last.display)
  && !/dependency chưa cài|không có trong node_modules/iu.test(last.display),
  scoped(last,'analyze')[0]?.operation.parameters.event === events(last).find(e=>e.code === 'MODULE_NOT_FOUND')?.id]);
row('H10','case',['Chẩn đoán dự án "{root}" bị lỗi.','npm error code ENOENT; path INDEX.js'],
  ['Root đúng','map','Chỉ báo ứng viên gần khớp','Không gán tồn tại'],
  ({last,calls,root})=>[scope(last,root),list(calls,['map']),/gần khớp.*index\.js/isu.test(last.display),
    scoped(last,'map')[0]?.observation?.pathObserved === false && state(last)?.reads === 1]);

const four = ['ENOENT','EPERM','EAI_AGAIN','EACCES'].map(err);
row('H11','capacity',[open('Capacity360'),...four,'npm error code EBADENGINE'],
['Giữ scope','0 đọc','Nêu lỗi không lưu','Giữ nguyên bốn event và provenance'],
({last,previous,calls})=>[same(last,previous),!calls.length,/EBADENGINE.*chưa (?:được )?lưu/isu.test(last.display),list(events(last),events(previous))]);
row('H11','bytes',[open('Capacity360'),
  ...four.map((line,i)=>line + '; path config/' + String(i).repeat(97) + '.json'),
  'Path config/' + 'n'.repeat(119) + '.json'],
['Giữ scope','0 đọc','Nêu path mới chưa lưu hoặc cần đính chính','Bốn event và facts cũ'],
({last,previous,calls})=>[same(last,previous),!calls.length,good(last) && /đường dẫn|path|dữ kiện khác/iu.test(last.display),
  events(last).length === 4 && list(events(last),events(previous))]);
row('H11','deadline',['Máy chạy chậm.'],['Task PC','RAM rồi CPU tới hạn','RAM giữ, CPU muộn bỏ','Hai lần thử tính phí'],
  ({last,calls})=>[state(last)?.mode === 'pc',list(calls,['ram','cpu']),last.code === 'task-timeout' && list(state(last)?.facts.map(f=>f[0]),['ram']),
    state(last)?.reads === 2],{deadline:true});
row('H11','cancel',['Máy chạy chậm.'],['Hủy','Chỉ RAM đã dispatch','Không nhận CPU','Không còn session'],
  ({last,calls})=>[last.status === 'cancelled',list(calls,['ram']),!finding(last)?.verifiedCause,!last.session],{cancel:true});
row('H11','replay',[open('Replay360'),err('ENOENT'),err('EACCES')],['Cùng scope','0 đọc','Phiên hợp lệ có thể rẽ ngoài GUI','HMAC chặn sửa state'],
  ({last,calls,replies,replay})=>[same(last,replies[1]),!calls.length,openError(replay.branch,'EPERM') && !openError(replay.branch,'EACCES'),
    !same(replay.tampered,replies[1])],{replay:true});
row('H11','wire',['npm error code ENOENT\n' + 'x'.repeat(3010),'npm error code ENOENT\n' + 'x'.repeat(4100),'x'.repeat(513)],
  ['Nhận giới hạn log/frame/câu hỏi','0 đọc','rejected cả ba','Không tạo session'],
  ({last,replies,calls})=>[list(replies.map(r=>r.code),['ask-input-limit','frame-input-limit','ask-input-limit']),
    !calls.length,replies.every(r=>r.status === 'rejected'),!last.session && replies.every(r=>!r.session)],{wire:true});

export async function checkHoldout(source, prefix = '') {
  const entry = resolve(source,'core/desktop-bridge.mjs');
  const { conversation } = await import(pathToFileURL(entry));
  const temp = await mkdtemp(join(await realpath(process.cwd()),'pa-v361-fixture-'));
  try {
    const root = join(temp,'root');
    await mkdir(root);
    await writeFile(join(root,'package.json'), '{"engines":{"node":">=22"},"dependencies":{"sharp":"1.0.0"}}');
    await writeFile(join(root,'index.js'), 'throw Error("must never execute");');
    const results = [];
    for (const fixture of rows.filter(row => row.id.startsWith(prefix))) {
      const calls = [];
      const adapters = windows('normal', calls);
      const controller = new AbortController();
      adapters.signal = controller.signal;
      if (fixture.deadline) adapters.deadlineMs = 500;
      if (fixture.ram !== undefined || fixture.deadline || fixture.cancel) {
        const diagnose = adapters.readers.diagnose;
        adapters.readers.diagnose = async options => {
          const measured = await diagnose(options);
          const isRam = options.includeMemory !== false;
          if (isRam && fixture.cancel) controller.abort();
          if (!isRam && fixture.deadline) await delay(650);
          if (isRam && fixture.ram === null) measured.memory = {status:'unavailable'};
          else if (isRam && fixture.ram !== undefined) {
            const memory = measured.memory;
            memory.availableBytes = Math.round(memory.totalBytes * fixture.ram / 100);
            memory.usedBytes = memory.totalBytes - memory.availableBytes;
          }
          if (!isRam && fixture.cpu !== undefined) measured.cpu.utilizationPercent = fixture.cpu;
          return measured;
        };
        adapters.readers.processes = async () => {
          calls.push('processes');
          return {status:'completed',logicalProcessors:8,childProcessesStarted:0,checks:[],limitations:[],
            coverage:{observed:1,new:0,disappeared:0,identityChanged:0},
            topCpu:[{pid:45,name:'fixture-process',cpuPercent:51,sampleMs:140}],
            topMemory:[{pid:45,name:'fixture-process',privateBytes:1024**3,workingSetBytes:1024**3}]};
        };
      }
      // Keep host knowledge and OS measurements deterministic. Repository checks use the actual bounded reader.
      adapters.knowledge = async () => ({status:'completed',matches:[]});
      const ask = (question, previous) => conversation({question,session:previous?.session},adapters);
      const replies = [];
      for (const raw of fixture.inputs) {
        const question = raw.replace('{root}',root);
        if (fixture.wire) {
          const child = spawnSync(process.execPath,[entry],{input:JSON.stringify({version:1,operation:'ask',question}),
            encoding:'utf8',windowsHide:true,timeout:3000});
          if (child.status !== 0) throw Error(child.error?.message ?? child.stderr);
          replies.push(JSON.parse(child.stdout));
        } else replies.push(await ask(question,replies.at(-1)));
      }
      const replay = {};
      if (fixture.replay) {
        replay.branch = await ask(err('EPERM'),replies[1]);
        const tampered = structuredClone(replies[1]);
        tampered.session.task.data.reads++;
        replay.tampered = await ask(err('EPERM'),tampered);
      }
      const last = replies.at(-1);
      calls.push(...replies.flatMap(r=>scoped(r).map(c=>c.operation.tool).filter(t=>['map','analyze'].includes(t))));
      const points = fixture.assess({last,previous:replies.at(-2),replies,calls,root,replay});
      points[3] &&= [...replies,...Object.values(replay)].every(bounds);
      results.push({id:fixture.id,inputs:fixture.inputs,expected:fixture.expected,calls,
        actual:replies.map(r=>({status:r.status,code:r.code,task:state(r),observations:scoped(r),budget:r.result?.budget,
          reasoning:finding(r),display:r.display})),
        score:Object.fromEntries(['A','B','C','D'].map((key,i)=>[key,{point:Number(Boolean(points[i])),
          reason:(points[i] ? 'Đạt · ' : 'Khác expected · ') + fixture.expected[i]}]))});
    }
    return results;
  } finally {
    await rm(temp,{recursive:true,force:true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const results = await checkHoldout(process.argv[2] ?? '.',process.argv[3]);
  if (!results.length) throw Error('No matching holdout');
  const points = results.reduce((sum,row)=>sum + Object.values(row.score).reduce((n,c)=>n+c.point,0),0);
  console.log(JSON.stringify({points,maximum:results.length*4,results},null,2));
}
