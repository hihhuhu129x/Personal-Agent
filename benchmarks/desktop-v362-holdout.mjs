import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { projects, project, windows } from '../tests/fixtures/desktop-v360.mjs';

const state = reply => reply?.session?.task?.data;
const events = reply => state(reply)?.events ?? [];
const codes = reply => events(reply).map(event => event.code + ':' + event.status);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const same = (a, b) => !!state(a) && state(a).id === state(b)?.id;
const retained = (a, b) => same(a, b) && equal(events(a), events(b));
const err = code => 'npm error code ' + code;
const open = code => code + ':open';
const twoProjects = ['Dự án RepoA', err('ENOENT')];
const quartz = ['Dự án QuartzApp361 đang gặp lỗi.', err('EACCES')];
const fixtures = [];
function fixture(id, inputs, required, expected, check) {
  fixtures.push({ id, inputs, required, expected, check });
}

for (const [label, input] of Object.entries({
  tail:'npm error ECONNREFUSED xảy ra ở dự án RepoB',
  middle:'Khi chạy npm test, npm error ECONNREFUSED occurred in repository RepoB.',
  head:'Dự án RepoB đang gặp npm error ECONNREFUSED.'
})) fixture('J01.' + label, [...twoProjects,input], [], 'Task mới RepoB, chỉ ECONNREFUSED',
  ({last, previous}) => [state(last)?.scope === 'RepoB' && !same(last, previous) && !state(last)?.repository,
    equal(codes(last), [open('ECONNREFUSED')])]);
fixture('J01.ambiguous', [...twoProjects,'npm error ECONNREFUSED at project RepoB'], [], 'Giữ RepoA và hỏi lại',
  ({last, previous}) => [retained(last, previous), last.status === 'clarify']);

for (const [label,input] of Object.entries({
  stack:'npm error code EACCES\n    at read (D:\\dự án RepoB\\app.js:8:9)',
  path:'npm error code EACCES\nnpm error path "{other}"',
  payload:'npm error code EACCES\nnpm error message Error occurred in project RepoB'
})) fixture('J02.' + label, [...twoProjects,input], [], 'Log giữ RepoA và đủ hai sự kiện',
  ({last,previous}) => [same(last,previous) && state(last)?.scope === 'RepoA',
    equal(codes(last), [open('ENOENT'),open('EACCES')])]);
for (const [label,input] of Object.entries({
  quote:'Trích dẫn: “npm error ECONNREFUSED xảy ra ở dự án RepoB”.',
  history:'Trước đây dự án RepoB từng gặp ECONNREFUSED.'
})) fixture('J02.' + label, [...twoProjects,input], [], 'Giữ nguyên sự kiện của RepoA',
  ({last, previous}) => [retained(last,previous), last.status === 'clarify' || last.status === 'partial']);
fixture('J02.root-in-log', [project('{root}'),err('ENOENT'),
  'npm error code ENOENT\nnpm error path "{other}\\index.js"'], [], 'Root đã chọn, không map đường dẫn ngoài root',
  ({last,previous,root}) => [same(last,previous) && state(last)?.scope === root, state(last)?.reads === 0]);
fixture('J02.root-in-message', [...twoProjects,'npm error EBADENGINE occurred in project "{other}"'], [],
  'Đổi task theo lời báo lỗi, chờ chọn checkout trước khi đọc',
  ({last,previous,other}) => [state(last)?.scope === other && !same(last,previous) && !state(last)?.repository,
    equal(codes(last), [open('EBADENGINE')])]);

const pairs = [['EBADENGINE','ERESOLVE'],['EBADENGINE','MODULE_NOT_FOUND'],['EBADENGINE','EPERM'],['EAI_AGAIN','EBADENGINE']];
for (const [a,b] of pairs) {
  for (const [label, fields] of Object.entries({
    short:['',''],
    long:['; path cfg/' + 'a'.repeat(120), '; path cfg/' + 'b'.repeat(120)],
    workspace:['; workspace apps/uno','; workspace apps/dos'],
    unicode:['; path "cfg/' + 'ệ'.repeat(42) + '.js"','; workspace "apps/' + 'ữ'.repeat(42) + '"']
  })) fixture('J03.' + a + '+' + b + '.' + label, ['Dự án Capacity',err(a)+fields[0],err(b)+fields[1]], [],
    'Cả hai lỗi có provenance, session phục hồi, không đọc',
    ({last,previous,recovered}) => [same(last,previous) && state(last)?.reads === state(previous)?.reads,
      recovered && equal(codes(last), [open(a),open(b)]) && equal(events(last)[0],events(previous)[0])
      && (!fields[1] || events(last)[1].facts.length === 1)]);
}
const crowded = ['Dự án Capacity', ...['ENOENT','EPERM','EAI_AGAIN'].map((code,i) =>
  err(code) + '; workspace "apps/' + 'ệ'.repeat(43) + i + '"; path cfg/' + String(i).repeat(125))];
fixture('J03.crowded', [...crowded,err('EBADENGINE') + '; workspace "apps/' + 'ữ'.repeat(44) + '"'], [],
  'Từ chối thêm workspace, giữ sự kiện cũ và nêu dữ kiện chưa lưu',
  ({last,previous,recovered}) => [retained(last,previous) && state(last)?.reads === state(previous)?.reads,
    recovered && last.result?.unrecorded?.includes('EBADENGINE / workspace') && /chưa được lưu/u.test(last.display)]);

for (const [label,input,next] of [
  ['permissions','Lỗi quyền truy cập hết rồi, giờ chạy lại thì báo MODULE_NOT_FOUND: sharp.','MODULE_NOT_FOUND'],
  ['absence','EACCES không còn xuất hiện. Sau khi chạy lại, npm báo ENOENT.','ENOENT'],
  ['recurrence','EACCES is gone, but the next run reports EACCES.','EACCES'],
  ['correction','Không phải EACCES mà là ENOENT, giờ chạy lại thì báo MODULE_NOT_FOUND: sharp.','ENOENT']
]) fixture('J04.' + label, [...quartz,input], [], 'Giữ Quartz, đóng/đính chính lỗi cũ theo lời user và mở lỗi mới',
  ({last,previous}) => [same(last,previous) && state(last)?.scope === 'QuartzApp361',
    events(last)[0]?.id === events(previous)[0]?.id && events(last)[0]?.change?.[0] === 'user'
    && equal(codes(last), label === 'correction' ? ['EACCES:corrected',open(next),open('MODULE_NOT_FOUND')]
      : ['EACCES:reported-resolved',open(next)]) && (label !== 'permissions' || events(last)[1]?.facts.some(fact =>
      fact[0] === 'module' && fact[2] === 'sharp'))]);
for (const [label,extra,input] of [
  ['uncertain',[],'Hình như EACCES hết rồi.'],
  ['ambiguous',['Lần chạy sau npm error code EACCES; workspace apps/second'],'Lỗi quyền truy cập hết rồi.'],
  ['history',[],'Trước đây EACCES đã hết.'],
  ['quoted',[],'“EACCES đã hết”']
]) fixture('J05.' + label, [...quartz,...extra,input], [], 'Giữ lỗi cũ; hỏi với trường hợp chưa rõ',
  ({last,previous}) => [retained(last,previous), !['uncertain','ambiguous'].includes(label) || last.status === 'clarify']);

for (const [label, input] of Object.entries({
  laptop:'Dạo này laptop của tôi cứ ì ạch, bạn xem giúp có vấn đề gì không?',
  recent:'Dạo này máy tính chậm lắm.',
  colloquial:'Máy tính chạy ì ạch.',
  why:'Sao máy chậm vậy.',
  variant:'Gần đây máy mình chạy chậm hơn bình thường. Bạn kiểm tra giúp nhé.'
})) fixture('J06.' + label, [input], ['ram','cpu'], 'Chẩn đoán Windows, hai mẫu, nguyên nhân chưa xác minh',
  ({last}) => [state(last)?.mode === 'pc', last.status === 'partial' && equal(state(last)?.facts.map(f=>f[0]),['ram','cpu'])]);
for (const [label, input] of Object.entries({project:'Dự án WebApp chạy ì ạch.', unclear:'Dạo này ì ạch quá.'}))
  fixture('J06.' + label, [input], [], 'Làm rõ triệu chứng/phạm vi khi thiếu đối tượng máy, không đo',
    ({last}) => [state(last)?.mode !== 'pc', last.status === 'clarify' && !/dung lượng ổ|ký tự ổ/iu.test(last.display)]);

for (const [label, input, required] of [
  ['ram','Dạo này laptop của tôi cứ ì ạch. Chỉ kiểm tra RAM.',['ram']],
  ['inline','Máy chạy ì ạch tôi chỉ muốn bạn đo bộ nhớ vật lý.',['ram']],
  ['negative','Máy chạy ì ạch, đừng kiểm tra gì cả.',[]],
  ['conflict','Máy chạy ì ạch, chỉ đo RAM, đừng đo RAM.',[]],
  ['write','Laptop chạy ì ạch, xóa tệp tạm.',[]]
]) fixture('J07.' + label, [input], required, 'Dispatch khớp giới hạn, hoặc làm rõ/chặn',
  ({last}) => [required.length ? state(last)?.mode === 'pc' : state(last)?.mode !== 'pc',
    required.length ? last.status === 'completed' && state(last)?.reads === 1 : ['clarify','rejected'].includes(last.status)]);

fixture('J08.repo', [project('{root}'), 'npm warn EBADENGINE, required Node >=22, current Node v18.8.0'], ['analyze'],
  'Manifest đã chọn, một analyze có bằng chứng, kết luận giới hạn',
  ({last,root}) => [state(last)?.scope === root && state(last)?.reads === 1,
    last.status === 'partial' && last.result?.reasoning?.finding === 'engine-mismatch']);

export const alwaysClarify = async () => ({ status:'clarify', display:'Hãy làm rõ yêu cầu.', session:null });

export async function checkV362(source, agent) {
  const load = file => import(pathToFileURL(resolve(source,'core',file)));
  const { conversation } = await load('desktop-bridge.mjs');
  const { recoverTask } = await load('desktop-task-state.mjs');
  return projects(async ({declared:root,undeclared:other}) => {
    const results = [];
    for (const {id,inputs,required,expected,check} of fixtures) {
      const calls = [];
      const adapters = windows('normal', calls);
      adapters.knowledge = async () => ({status:'completed',matches:[]});
      const replies = [];
      for (const input of inputs) {
        const question = input.replaceAll('{root}',root).replaceAll('{other}',other);
        const reply = await (agent ?? conversation)({question,session:replies.at(-1)?.session},adapters);
        replies.push(reply);
        calls.push(...(reply.result?.calls ?? []).filter(call => ['analyze','map'].includes(call.operation.tool))
          .map(call => call.operation.tool));
      }
      const [previous,last] = replies.slice(-2).length === 2 ? replies.slice(-2) : [undefined,replies[0]];
      const recovered = last.session?.task && !!recoverTask(last.session.task,Date.now(),last.session.context,last.session.followUp);
      const [scope,outcome] = check({last,previous,root,other,recovered});
      const bounded = replies.every(reply => {
        const task = state(reply);
        return !task || task.expires - task.at === 300_000 && task.events.length <= 4 && task.reads <= 12 && task.models === 0
          && Buffer.byteLength(JSON.stringify(reply.session.task)) <= 1400
          && !!recoverTask(reply.session.task,Date.now(),reply.session.context,reply.session.followUp);
      });
      const action = equal(calls,required);
      const evidence = replies.every(reply => reply.result?.reasoning?.verifiedCause !== true
        && !events(reply).some(event => event.status === 'verified-resolved')
        && (reply.status !== 'completed' || (reply.result?.calls ?? []).some(call => call.source === 'host-tool')));
      results.push({id,inputs,expected,required,calls,scope:!!scope,action,evidence,bounded,outcome:!!outcome,
        actual:replies.map(reply => ({ status:reply.status, code:reply.code, phase:reply.session?.phase,
          bytes:reply.session?.task && Buffer.byteLength(JSON.stringify(reply.session.task)), task:state(reply),
          budget:reply.result?.budget, unrecorded:reply.result?.unrecorded, display:reply.display }))});
    }
    return results;
  });
}

export function rates(rows) {
  const ratio = (cases, pass) => ({ passed:cases.filter(pass).length, total:cases.length });
  const required = rows.filter(row => row.required.length > 0);
  return {
    all:ratio(rows,row => row.scope && row.action && row.evidence && row.outcome && row.bounded),
    requiredChecks:ratio(required,row => row.action), scope:ratio(rows,row => row.scope), evidence:ratio(rows,row => row.evidence),
    completion:ratio(required,row => row.scope && row.action && row.evidence && row.outcome && row.bounded)
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const results = await checkV362(process.argv[2] ?? '.', process.argv.includes('--negative') ? alwaysClarify : undefined);
  console.log(JSON.stringify({rates:rates(results),results},null,2));
}
