import { blockedPcRequest, confirmPcRoute, currentPcQuestion, normalizePcQuestion, routePcIntent, rulePcIntent } from './pc-intent.mjs';
import { exactKeys } from './tool-contract.mjs';
import { explicitWindowsPath as explicitPath, folderSelection, unquote } from './desktop-path.mjs';
import { githubUrl } from './github-url.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';
import { modelNotice } from '../models/local-model-profile.mjs';

const scopes = {
  checkup: 'CPU, RAM vật lý và tiến trình',
  'cpu-ram': 'CPU và RAM vật lý',
  processes: 'các tiến trình dùng nhiều CPU hoặc RAM',
  apps: 'phần mềm đăng ký trong Windows'
};
const waits = ['drive', 'folder', 'large-files', 'process', 'repository', 'model'];
const maxGoal = 100_000 * 1024 ** 3;

export function validFollowUp(value) {
  if (!value || !waits.includes(value.wait)) return false;
  if (value.wait === 'model') return exactKeys(value, ['wait', 'intent']) && Object.hasOwn(scopes, value.intent);
  if (Object.hasOwn(value, 'thresholdBytes')) {
    return value.wait === 'large-files' && exactKeys(value, ['wait', 'thresholdBytes'])
      && Number.isSafeInteger(value.thresholdBytes) && value.thresholdBytes >= 0 && value.thresholdBytes < Number.MAX_SAFE_INTEGER;
  }
  if (Object.hasOwn(value, 'goalBytes')) {
    return ['drive', 'folder'].includes(value.wait) && exactKeys(value, ['wait', 'goalBytes'])
      && Number.isSafeInteger(value.goalBytes) && value.goalBytes > 0 && value.goalBytes <= maxGoal;
  }
  return exactKeys(value, ['wait']);
}

const tool = (intent, parameters = {}) => ({ status: 'ready', intent, ...parameters });
const reply = (status, display, followUp, code) => ({ status, display, followUp, code });
const askDrive = goalBytes => reply('clarify', 'Bạn muốn xem ổ nào? Ví dụ, nhập D:.',
  { wait: 'drive', ...(goalBytes && { goalBytes }) }, 'pc-drive-required');
const askFolder = (goalBytes, wait = 'folder') => reply('clarify', goalBytes
  ? 'Hãy nhập đường dẫn đầy đủ của thư mục bạn muốn kiểm tra, hoặc nhập ký tự ổ để xem dung lượng còn trống. '
    + 'Tôi sẽ đọc kích thước tệp và thư mục để bạn có dữ liệu cân nhắc.'
  : 'Bạn muốn xem thư mục nào? Hãy nhập đường dẫn đầy đủ, ví dụ D:\\Du an.',
{ wait, ...(goalBytes && { goalBytes }) }, 'pc-folder-required');
const askProcess = () => reply('clarify', 'Bạn muốn đo RAM của ứng dụng nào? Ví dụ, nhập Chrome hoặc msedge.exe.',
  { wait: 'process' });
const askRepo = () => reply('clarify', 'Hãy nhập đường dẫn đầy đủ tới checkout cục bộ hoặc gửi URL GitHub công khai.',
  { wait: 'repository' });
const disk = /^(?:(?:con |the |con the )?o(?: dia)? ([a-z]):?(?: (?:con (?:trong )?bao nhieu(?: dung luong| cho trong)?|con dung luong bao nhieu|con trong bao nhieu|thi sao))?|(?:kiem tra|xem|do|bao|cho biet) (?:dung luong(?: trong)?|cho trong) o(?: dia)?(?: ([a-z]):?)?|(?:dung luong|cho trong) (?:cua )?o(?: dia)?(?: ([a-z]):?)?(?: con bao nhieu)?)$/u;
const processPattern = /^(?:kiem tra(?: xem)? |xem |do |cho (?:toi )?biet )?(?:ram|bo nho)(?: dang duoc su dung)? (?:cua|boi) ([a-z\d][a-z\d_.-]{0,59})(?: la bao nhieu| bao nhieu)?$|^(?:kiem tra(?: xem)? |xem |cho (?:toi )?biet )?(?:ung dung |trinh duyet )?([a-z\d][a-z\d_.-]{0,59}) (?:dang )?(?:chiem|dung|ton|ngon|su dung) bao nhieu (?:ram|bo nho)$/u;
const folderPrefix = /^(?:(?:kiem tra|xem|phan tich|thong ke|do|liet ke|tim) )?(dung luong|tep lon|file lon)(?: (?:trong|cua|tai))? (?:thu muc|folder)(?: |$)/u;
const repoSubject = /^(?:(?:hay|vui long) )?(?:phan tich|danh gia|review|doc) (?:(?:kha nang (?:chay|cai dat|build|test)(?: cua)?|run readiness of) )?(?:du an|repo(?:sitory)?)(?: github)?(?: nay)?$/u;
const installGuidance = / va (?:huong dan|chi cach|goi y) cai(?: dat)?$/u;
const repoText = text => repoSubject.test(text.replace(installGuidance, ''));
const downloadForReview = /^(?:(?:toi|minh) muon )?tai (?:du an|repo(?:sitory)?)(?: github)?$/u;
const reviewLink = /^(?:(.*?) +)?(?:"(https:\/\/github\.com\/[^"\s]+)"([.!?]?)|(https:\/\/github\.com\/[^"\s]+))(?: +(.+))?$/iu;
const reviewCourtesy = /^(?:(?:hay|ban hay|vui long|please|(?:toi|minh) (?:muon|can)|i (?:want|need) to|giup (?:toi|minh)|help me) )+/u;
const reviewPoliteness = /(?:^| )(?:giup (?:toi|minh)|nhe|nhi|a|please)$/u;
const installAction = '(?:cai(?: dat)?|install)';
const installTarget = '(?:(?:(?:ung dung|phan mem|app|du an|repo(?:sitory)?)(?: tu)?|tu|from)(?: github)?|github)';
const installHead = new RegExp(`^(?:(?:huong dan(?: (?:toi|minh))?|chi cach|show me how to) )?(?:(?:tai(?: xuong)? (?:va|roi)|download and) )?${installAction}(?: (?:the )?${installTarget})?$`, 'u');
const compatibilityHead = /^(?:check compatibility(?: (?:cua|of))?|(?:kiem tra(?: xem)?|phan tich|danh gia) (?:kha nang (?:tuong thich|chay)(?: cua)?|tuong thich(?: cua)?))$/u;
const reviewTarget = / (?:ung dung|phan mem|du an|repo(?:sitory)?|app)(?: github)?$/u;
const targetOnly = /^(?:ung dung|phan mem|du an|repo(?:sitory)?|app)(?: github)?$/u;
const host = '(?:windows(?: (?:10|11))?|(?:may(?: tinh)?|pc)(?: (?:cua )?(?:toi|minh|nay))?|my (?:pc|computer))';
const onHost = new RegExp(`^(?:tren|voi|cho|on|with) ${host}$`, 'u');
const runsOnHost = new RegExp(`^(?:co )?(?:chay duoc (?:tren ${host} )?khong|tuong thich (?:voi|tren) ${host}(?: khong)?|run on ${host})$`, 'u');
const installHelp = new RegExp(`^(?:(?:va|and) )?(?:huong dan|chi cach|giup (?:toi|minh)|help me|goi y) ${installAction}$`, 'u');

function linkedProjectGoal(head, tail) {
  const prefix = head.replace(reviewCourtesy, '');
  const clauses = tail.split(/[.!?](?: +|$)/u);
  const suffix = (clauses.shift() ?? '').replace(reviewPoliteness, '');
  const review = repoText(head) || repoText(prefix);
  const install = installHead.test(prefix) || review && /\bcai(?: dat)?\b/u.test(head);
  const compatibility = compatibilityHead.test(prefix.replace(reviewTarget, ''));
  if (clauses.length) {
    const checkThenGuide = /^(?:kiem tra(?: xem)?|check) (?:kha nang )?(?:tuong thich|compatibility)(?: va (?:giup (?:toi|minh)|huong dan) cai(?: dat)?)?$/u;
    if (!install || clauses.length !== 1 || !checkThenGuide.test(clauses[0].replace(reviewCourtesy, '').replace(reviewPoliteness, '')))
      return;
  }
  if (install && (!suffix || onHost.test(suffix))) return 'install-project';
  if (review && installHelp.test(suffix)) return 'install-project';
  if (compatibility && (!suffix || onHost.test(suffix))
    || runsOnHost.test(suffix) && (targetOnly.test(prefix) || /^(?:kiem tra(?: xem)?|xem) (?:ung dung|du an|repo(?:sitory)?)(?: github)?$/u.test(prefix)
      || prefix === 'can')) return 'check-project-compatibility';
}
const slow = /^(?:may(?: tinh)? (?:toi|minh) (?:hom nay )?(?:hoi |rat |qua )?(?:i|cham|lag|giat|bi cham|bi lag)(?: lam| qua)?(?:,? (?:kiem tra|xem)(?: giup (?:toi|minh))?)?|(?:kiem tra|xem) (?:giup (?:toi|minh) )?(?:vi sao |tai sao )?may(?: tinh)? (?:toi |minh )?(?:dang |bi |chay )?(?:i|cham|lag|giat))$/u;
const startup = /^(?:(?:kiem tra|xem|liet ke|kiem ke|cho (?:toi )?biet) )?(?:(?:cac )?(?:ung dung|phan mem|chuong trinh)(?: nao)? (?:tu )?(?:khoi dong|mo|chay) (?:cung|voi|cung voi|khi vao) windows|(?:danh sach )?ung dung khoi dong)$/u;
const processAliases = new Map([['google chrome', 'chrome'], ['microsoft edge', 'msedge'], ['edge', 'msedge'],
  ['mozilla firefox', 'firefox'], ['brave browser', 'brave']]);
const processSelector = text => {
  const name = processAliases.get(text) ?? text.replace(/\.exe$/u, '');
  return /^[a-z\d][a-z\d_.-]{0,59}$/u.test(name) ? name : null;
};
const folderTool = (intent, value, goalBytes) => {
  const selected = folderSelection(value);
  if (selected) return tool(intent, { path: selected.folder, ...(selected.alternate && { alternate: selected.alternate }),
    ...(goalBytes && { goalBytes }) });
};
const repoUrl = (url, goal) => ({
  ...reply('clarify', 'Bạn đã chọn ' + url + '. '
    + (goal === 'install-project' ? 'Bước đề xuất trước khi cài là đọc dự án và xem phương án tương thích. '
      : goal === 'check-project-compatibility' ? 'Bước đề xuất là đọc các yêu cầu hệ thống của dự án. ' : '')
    + 'Mới có URL. Commit, manifest, yêu cầu runtime và khả năng chạy chưa được kiểm tra. '
    + 'Hãy gửi đường dẫn checkout cục bộ hoặc bấm “Mở Dự án tin cậy”, rồi chọn Tải và đọc.',
  { wait: 'repository' }),
  goal,
  reviewHandoff: { kind: 'github-review', url }
});

export function routeGithubReview(question) {
  if (Buffer.byteLength(question) > 512 || /[\p{Cc}\p{Cf}]/u.test(question) || sensitiveKnowledge(question)) return;
  const link = reviewLink.exec(question.trim());
  if (!link) return;
  const [, head, quoted, punctuation, bare, tail] = link;
  const prefix = normalizePcQuestion(head ?? '');
  const suffix = normalizePcQuestion(tail ?? '');
  const sentenceBreak = tail && (punctuation === '.' || bare?.endsWith('.'));
  const explicit = linkedProjectGoal(prefix, sentenceBreak ? '. ' + suffix : suffix);
  const legacy = tail ? !punctuation && (repoSubject.test(prefix) && installGuidance.test(' ' + suffix)
    || downloadForReview.test(prefix) && suffix === 've de kiem tra') : !head || repoText(prefix);
  if (!explicit && !legacy) return;
  const url = githubUrl(quoted ?? bare) ?? (head && bare && (!tail || explicit) && !/[\/][.!?]$/u.test(bare)
    && /[.!?]$/u.test(bare) ? githubUrl(bare.slice(0, -1)) : null);
  if (url) return repoUrl(url, explicit ?? (installGuidance.test(` ${suffix || prefix}`) || /kha nang cai dat/u.test(prefix)
    ? 'install-project' : 'review-project'));
}

export function missingGithubProject(question) {
  const text = normalizePcQuestion(question).replace(reviewCourtesy, '').replace(reviewPoliteness, '');
  const goal = installHead.test(text) && /\b(?:github|du an|repo(?:sitory)?|ung dung|phan mem|app)\b/u.test(text) ? 'install-project'
    : compatibilityHead.test(text.replace(reviewTarget, '')) || /^(?:kiem tra(?: xem)? )?(?:du an|repo(?:sitory)?|ung dung)(?: nay| do)? (?:co )?chay duoc(?: tren may(?: tinh)?(?: (?:cua )?(?:toi|minh))?)? khong$/u.test(text)
      ? 'check-project-compatibility' : undefined;
  if (goal) return { ...askRepo(), goal };
}

const sizeUnits = new Map([['byte', 1], ['bytes', 1], ['b', 1], ['kb', 1e3], ['kib', 1024],
  ['mb', 1e6], ['mib', 1024 ** 2], ['gb', 1e9], ['gib', 1024 ** 3], ['tb', 1e12], ['tib', 1024 ** 4]]);
const sizedFiles = /^(?:tim(?: lai)?|xem(?: lai)?|liet ke|loc|thong ke) (?:cac |nhung )?(?:tep(?: tin)?|tap tin|file)(?: co (?:kich thuoc|dung luong))? (?:lon hon|vuot(?: qua)?|tren)\b *(.*)$/u;
const folderSubject = /^(?:(?:kiem tra|xem|cho biet|do|tinh) )?(?:thu muc|folder)(?: (?:nay|do))?$/u;
const fileQuestion = /^(?:(?:kiem tra|xem|kiem tra xem) )?co (?:tep(?: tin)?|tap tin|file) nao(?: co (?:kich thuoc|dung luong))? (?:lon hon|vuot(?: qua)?|tren) (.+) khong$/u;
const folderAmount = /^(?:(?:dang )?(?:chiem|ton|dung|su dung|nang) bao nhieu(?: dung luong)?|(?:co )?(?:dung luong|kich thuoc) (?:la )?bao nhieu)$/u;
const politeEnd = / (?:giup toi|giup minh|nhe|nhi|a)$/u;
const fileScope = /(?:^|\s+)(?=["\\/]|[a-z]:[\\/]|[a-z][a-z\d+.-]*:\/\/)/iu;
const localDrive = /^(?:(?:o|o dia) )?([a-z]):?$/u;
const invalidFolder = () => reply('clarify', 'Hãy nhập đường dẫn đầy đủ trên ổ cục bộ, ví dụ D:\\Du an. '
  + 'Đường dẫn mạng, đường dẫn tương đối và thành phần “..” nằm ngoài phạm vi.', undefined, 'invalid-local-directory');
const blockedFile = () => reply('rejected', 'Tôi chỉ đọc kích thước tệp và thư mục. Hãy gửi riêng yêu cầu kiểm tra.',
  undefined, 'unsupported-pc-request');
const sensitiveFile = () => reply('rejected', 'Hãy bỏ thông tin nhạy cảm khỏi yêu cầu rồi gửi lại.');
const invalidSize = () => reply('clarify',
  'Hãy nhập lại ngưỡng. Dùng số nguyên không có dấu phân nhóm hoặc đổi đơn vị, ví dụ 1500 MB hoặc 1,5 MB.',
  undefined, 'pc-file-size-required');

export function parseFileSize(text) {
  const size = /^(\d{1,16})(?:[,.](\d{1,12}))?\s*([a-z]+)\b *(.*)$/iu.exec(text);
  const unit = sizeUnits.get(size?.[3].toLowerCase());
  if (!unit || size[1].length <= 3 && size[2]?.length === 3) return null;
  const fraction = size[2] ?? '';
  const bytes = BigInt(size[1] + fraction) * BigInt(unit) / 10n ** BigInt(fraction.length);
  return bytes < BigInt(Number.MAX_SAFE_INTEGER) ? { thresholdBytes: Number(bytes), rest: size[4] } : null;
}

function separateTail(value, pattern) {
  for (const space of value.matchAll(/\s+/gu)) {
    if (pattern.test(normalizePcQuestion(value.slice(space.index)).replace(politeEnd, ''))) {
      return value.slice(0, space.index);
    }
  }
}

function chainedFileAction(value) {
  const tail = normalizePcQuestion(value.replace(/^"[^"]*"/u, ''));
  return tail.split(/[,;]|\b(?:roi|sau do|dong thoi|va)\b/u).slice(1).some(blockedPcRequest);
}

function selectedLargeFiles(value, thresholdBytes) {
  const drive = localDrive.exec(normalizePcQuestion(value));
  const path = drive ? drive[1].toUpperCase() + ':\\' : value;
  if (chainedFileAction(value)) return blockedFile();
  const selected = folderTool('large-files', path);
  return selected ? { ...selected, thresholdBytes } : invalidFolder();
}

export function routeFolderFileQuestion(question) {
  const input = question.trim();
  const start = fileScope.exec(input);
  if (!start) return;
  const head = normalizePcQuestion(input.slice(0, start.index))
    .replace(/^(?:hay|vui long|nho ban) /u, '').replace(/^(?:trong|tai|o) /u, '');
  if (!folderSubject.test(head)) return;
  const raw = input.slice(start.index + start[0].length);
  const path = separateTail(raw, fileQuestion);
  if (!path) return;
  if (sensitiveKnowledge(question)) return sensitiveFile();
  const [, amount] = fileQuestion.exec(normalizePcQuestion(raw.slice(path.length)).replace(politeEnd, ''));
  const size = parseFileSize(amount);
  if (!size || size.rest) return invalidSize();
  return selectedLargeFiles(path.replace(/[,;]$/u, ''), size.thresholdBytes);
}

// These single-tool forms have their own scope. Keep them out of the
// multi-measurement planner so an explicit size filter cannot turn into a volume check.
export function routeFileQuestion(question, followUp) {
  const scoped = routeFolderFileQuestion(question);
  if (scoped) return scoped;
  const input = question.trim();
  const start = fileScope.exec(input);
  const raw = start && input.slice(start.index + start[0].length);
  const head = normalizePcQuestion(start ? input.slice(0, start.index) : input)
    .replace(/^(?:hay|vui long|nho ban) /u, '').replace(politeEnd, '');
  const large = sizedFiles.exec(head);
  if (large) {
    if (sensitiveKnowledge(question)) return sensitiveFile();
    if (blockedPcRequest(head)) return blockedFile();
    const size = parseFileSize(large[1]);
    if (!size) return invalidSize();
    const { thresholdBytes, rest } = size;
    const place = rest.replace(/^(?:(?:trong|tren|tai|o trong) +|o (?=(?:o |thu muc\b|folder\b)))/u, '');
    const locationLabel = /^(?:(?:trong|tren|tai|o) ?)?(?:(?:o|o dia|thu muc|folder))?$/u;
    if (raw && locationLabel.test(place)) {
      const value = separateTail(raw, /^(?:giup toi|giup minh|nhe|nhi|a)$/u) ?? raw;
      return selectedLargeFiles(value, thresholdBytes);
    }
    if (!raw && localDrive.test(place) && place) return selectedLargeFiles(place, thresholdBytes);
    if (raw || place && !locationLabel.test(place)) return invalidFolder();
    return reply('clarify', 'Bạn muốn tìm trên ổ hoặc thư mục nào? Hãy nhập D: hoặc đường dẫn đầy đủ.',
      { wait: 'large-files', thresholdBytes }, 'pc-folder-required');
  }
  if (raw && folderSubject.test(head)) {
    const value = separateTail(raw, folderAmount);
    if (value) {
      if (sensitiveKnowledge(question)) return sensitiveFile();
      if (chainedFileAction(value)) return blockedFile();
      return folderTool('folder-usage', value) ?? invalidFolder();
    }
  }
  const subject = /^(?:thu muc|folder)(?: nay| do)? (.+)$/u.exec(head);
  if (!raw && subject) {
    if (folderAmount.test(subject[1])) return askFolder();
    if (separateTail(subject[1], folderAmount)) return invalidFolder();
  }
  if (followUp?.wait === 'large-files' && validFollowUp(followUp) && Object.hasOwn(followUp, 'thresholdBytes')
    && (localDrive.test(head) || start?.index === 0)) {
    if (sensitiveKnowledge(question)) return sensitiveFile();
    return selectedLargeFiles(input, followUp.thresholdBytes);
  }
}

export async function routeDesktopQuestion(question, { followUp, propose, desktop, file = routeFileQuestion(question, followUp) } = {}) {
  if (file) return file;
  const review = routeGithubReview(question);
  if (review) return review;
  const text = currentPcQuestion(normalizePcQuestion(question))
    .replace(/^(?:hay|vui long|nho ban) /u, '').replace(/ (?:giup toi|giup minh|nhe|nhi|a)$/u, '');
  const literal = unquote(question);
  const selectedDisk = disk.exec(text);
  const drive = selectedDisk?.slice(1).find(Boolean)
    ?? (followUp?.wait === 'drive' || (followUp?.wait === 'folder' && followUp.goalBytes)
      ? /^([a-z]):?$/u.exec(text)?.[1] : undefined);
  if (drive) return tool('storage', { drive: drive.toUpperCase() + ':', goalBytes: followUp?.goalBytes });
  if (selectedDisk || /^(?:o dia|o nao) con (?:trong )?bao nhieu(?: dung luong)?$/u.test(text)) {
    return askDrive(followUp?.goalBytes);
  }
  if (slow.test(text)) return tool('checkup');
  if (startup.test(text)) return tool('startup');
  if (/^(?:(?:kiem tra(?: xem)?|xem|do) )?(?:ung dung|chuong trinh) (?:nay|do) (?:dang )?(?:chiem|dung) bao nhieu ram$/u.test(text)) {
    return askProcess();
  }
  const app = processPattern.exec(text.replace(/\b(?:google chrome|microsoft edge|mozilla firefox|brave browser)\b/gu,
    name => processAliases.get(name)));
  if (app) return tool('process-memory', { name: processSelector(app[1] ?? app[2]) });
  const goal = /^(?:(?:toi|minh) muon |can )?(?:giai phong|lay lai|thu hoi) (\d{1,6}(?:[,.]\d{1,2})?) (gb|gib)(?: dung luong)?(?:,? (?:thi )?(?:nen lam gi|lam the nao|nen bat dau tu dau))?$/u.exec(text);
  if (goal) {
    const bytes = Math.round(Number(goal[1].replace(',', '.')) * (goal[2] === 'gb' ? 10 ** 9 : 1024 ** 3));
    if (bytes > 0 && bytes <= maxGoal) return askFolder(bytes);
  }

  const repo = /^(.*?)\s+("?[a-z]:[\\/].+)$/iu.exec(question);
  const prefix = repo ? currentPcQuestion(normalizePcQuestion(repo[1])) : text;
  const folderRequest = prefix.replace(/ (?:la )?bao nhieu$/u, '');
  const folder = folderPrefix.exec(folderRequest);
  if (folder && folder[0].trimEnd() === folderRequest) {
    const value = repo && repo[2];
    if (!value) return askFolder(undefined, folder[1] === 'dung luong' ? 'folder' : 'large-files');
    const selected = folderTool(folder[1] === 'dung luong' ? 'folder-usage' : 'large-files', value);
    if (selected) return selected;
  }
  if (repo && repoText(prefix)) {
    const value = unquote(repo[2]);
    if (explicitPath(value)) return tool('repository-review', { path: value });
  }
  if (repoText(text)) return askRepo();
  if (['folder', 'large-files'].includes(followUp?.wait)) {
    const selected = folderTool(followUp.wait === 'folder' ? 'folder-usage' : 'large-files', question, followUp.goalBytes);
    if (selected) return selected;
  }
  if (followUp?.wait === 'repository') {
    if (explicitPath(literal)) return tool('repository-review', { path: literal });
  }
  if (followUp?.wait === 'process' && processSelector(text) && !/^(?:khong|thoi|dung|huy|co|ok)$/u.test(text)) {
    return tool('process-memory', { name: processSelector(text) });
  }
  if (followUp?.wait === 'model' && /^(?:dong y|xac nhan|do di)$/u.test(text)) {
    return confirmPcRoute({ status: 'confirmation-required', intent: followUp.intent }, async () => true);
  }
  if (followUp && /^(?:khong(?: can)?|thoi|huy|bo qua)$/u.test(text)) {
    return reply('completed', 'Đã bỏ yêu cầu đang chờ.');
  }
  const pcRule = rulePcIntent(question, { desktop });
  const symptomScope = 'Hiện tượng xảy ra trên cả máy hay chỉ trong một ứng dụng? Nếu muốn đo, hãy nêu phép đo như RAM hoặc CPU.';
  if (pcRule.code === 'pc-symptom-target')
    return reply('clarify', 'Lỗi xảy ra trên cả máy hay trong một ứng dụng? Hãy nêu ứng dụng và thao tác lúc xảy ra.');
  if (pcRule.choices && !propose)
    return reply('clarify', symptomScope);
  if (pcRule.status === 'unmatched' && !propose) {
    return reply('clarify', 'Bạn muốn đo CPU và RAM, kiểm tra tình trạng máy, xem tiến trình hay kiểm kê phần mềm?');
  }
  const route = await routePcIntent(question, { propose, desktop });
  if (route.status === 'confirmation-required') {
    return reply('clarify', 'Ollama đề xuất đo ' + scopes[route.intent] + '. '
      + 'Gõ “Đồng ý” để xác nhận phạm vi này, hoặc nhập một yêu cầu khác.', { wait: 'model', intent: route.intent });
  }
  if (route.status === 'clarify' && route.code === 'pc-drive-required') return askDrive();
  if (route.status === 'clarify' && route.code === 'pc-folder-required') return askFolder(undefined, 'large-files');
  if (route.code?.startsWith('ollama-') || ['pc-model-unavailable', 'pc-model-timeout','pc-model-cancelled'].includes(route.code)) {
    const code = route.code.replace('pc-model-', 'ollama-');
    return reply('clarify', modelNotice(code) + ' ' + (pcRule.choices ? symptomScope
      : 'Bạn có thể ghi rõ phép đo, ví dụ “Kiểm tra CPU và RAM”.'),
      undefined, route.code);
  }
  if (pcRule.choices && route.status !== 'ready')
    return reply('clarify', symptomScope);
  if (route.code === 'pc-clarification-required' || route.code === 'pc-model-invalid'
    || route.code === 'pc-model-budget' || route.code === 'pc-model-rejected') {
    return reply('clarify', 'Bạn có thể ghi rõ phép kiểm tra, ví dụ “Kiểm tra CPU và RAM” hoặc “Liệt kê tiến trình”.');
  }
  if (route.status === 'rejected' && route.code === 'unsupported-pc-request') {
    return reply('rejected', 'Tôi hỗ trợ các phép kiểm tra chỉ đọc. Hãy nêu thông tin bạn cần, '
      + 'ví dụ “Ổ D còn bao nhiêu dung lượng?”.', undefined, route.code);
  }
  return route;
}
