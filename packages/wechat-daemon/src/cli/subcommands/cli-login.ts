import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  print,
  WEMIND_ROOT,
  accountDir,
  deriveAccountKey,
  registerAccount,
  setDefaultKey,
  getDefaultKey,
  listAccounts,
  fetchQRCode,
  pollQRStatus,
  saveQrState,
  saveAccountTo,
  clearSessionPause,
  qrPng,
  qrTerminal,
  notifyStart,
  addAllowFrom,
  loadAccount as readAccount,
} from "@wemind/wechat-ilink-core";
import { bridgeReady, viaBridge } from "../cli-context.js";

const BASE = process.env.WEMIND_ILINK_BASE?.trim() || "https://ilinkai.weixin.qq.com";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 官方状态机里 WeMind 尚未实现的四种高级态。以前它们落进默认分支按「等待」轮询到 15 分钟超时，
 * 用户只看到二维码一直转、不知道需要做什么；这里直接失败并给出可执行的下一步。
 * 导出仅供单测。
 */
export function loginUnsupportedHint(status: string, redirectHost?: string): string {
  if (status === "need_verifycode")
    return "本次登录需要输入验证码，wemind login 暂不支持该步骤。请稍后重试；若反复出现，请先确认微信侧没有待处理的登录验证。";
  if (status === "verify_code_blocked")
    return "验证码尝试次数过多，微信暂时阻止了这次登录。请稍后（通常几十分钟后）再重新扫码。";
  if (status === "scaned_but_redirect" || status === "binded_redirect") {
    const host = redirectHost ? `（微信要求切换到 ${redirectHost}）` : "";
    return `本次登录需要切换到微信指定的接入点${host}，wemind login 暂不支持该步骤。请稍后重试。`;
  }
  return `登录遇到暂不支持的状态「${status}」。请稍后重试。`;
}

function openFile(p: string): void {
  try {
    if (process.platform === "win32")
      spawn("cmd", ["/c", "start", "", p], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref();
    else
      spawn(process.platform === "darwin" ? "open" : "xdg-open", [p], {
        detached: true,
        stdio: "ignore",
      }).unref();
  } catch {
    /* ignore */
  }
}

export type LoginCliDeps = {
  /** 登录成功后自动启动（`--start`）：由入口注入，模块不反向依赖 manage.ts。 */
  startDaemon: (key: string, runner?: string) => { ok: boolean; msg: string; already?: boolean };
  /** 单测用：确认是否把新账号设为默认；缺省时 TTY 下用 readline 询问。 */
  confirmDefault?: (question: string) => Promise<boolean>;
  /** 单测用：是否交互式终端；默认看 stdin/stdout 是否 TTY。 */
  interactive?: () => boolean;
};

/** 默认账号影响哪些地方：登录时向用户说明，避免改默认后疑惑。 */
export const DEFAULT_ACCOUNT_EFFECTS =
  "默认账号会影响：CLI 里省略账号的会话/任务/日志等命令、外部 Agent 未指定 --key 的控制 MCP、TUI 初始选中的账号。\n" +
  "不影响：显式写出的账号或 --key、大脑和 worker（始终用各自账号）、start/stop/restart 不带参数（作用于全部账号）。";

export type FinalizeStagingResult = {
  key: string;
  msg: string;
  /** 本次是否新建了账号（同一微信号重登不算）。 */
  created: boolean;
  /** 登录前是否一个账号都没有（首个账号自动成为默认）。 */
  firstAccount: boolean;
  /** 登录前的默认账号（没有则为 undefined）。 */
  previousDefault?: string;
  /** 登录后当前账号是否为默认。 */
  isDefault: boolean;
};

/**
 * 每次登录一个独立暂存目录：两个 `wimind login` 并发时不能互删二维码/凭证。
 * 用 `mkdtemp`（POSIX 0700）而不是固定 `.staging/`，也不写进任何已登记账号的数据目录。
 * 导出仅供单测。
 */
export function createLoginStagingDir(): string {
  fs.mkdirSync(WEMIND_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(WEMIND_ROOT, ".staging-"));
}

/**
 * 把本次登录的暂存目录按 botId 收进账号目录 + 登记。
 * 目录已存在（同一微信号重新扫码）时**并入**而不是报错：只覆盖本次新写的凭证，保留会话/白名单/大脑配置——
 * `logout` 明确保留目录以便重登，若这里拒绝，那条路径与文档承诺的「重新登录」都无法执行。
 */
export function finalizeStaging(staging: string, label?: string): FinalizeStagingResult {
  const acc = readAccount(staging);
  if (!acc?.botId) throw new Error(`staging 无有效登录（${staging}）`);
  const key = deriveAccountKey(acc.botId);
  const dest = accountDir(key);
  const existed = fs.existsSync(dest);
  const beforeAccounts = listAccounts();
  const firstAccount = beforeAccounts.length === 0;
  const previousDefault = getDefaultKey();
  const prevLabel = existed ? beforeAccounts.find((a) => a.key === key)?.label : undefined;
  if (existed) {
    if (!fs.statSync(dest).isDirectory())
      throw new Error(`账号路径已存在但不是目录: ${dest}（请先处理该路径再重登）`);
    // 逐项覆盖暂存目录里的文件（account.json 等），不删除目标目录中的其它内容。
    fs.cpSync(staging, dest, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  } else {
    fs.renameSync(staging, dest);
  }
  for (const f of [
    "login-code.png",
    "login-code.txt",
    // 旧版文件名：升级前写入的残留一起清掉，账号目录里不留下过期二维码
    "qrcode.png",
    "qrcode.txt",
    "qr_login.json",
    "poll.out",
    "poll.err",
    "auto.out",
    "auto.err",
  ]) {
    try {
      fs.unlinkSync(path.join(dest, f));
    } catch {
      /* ignore */
    }
  }
  const meta = registerAccount({
    key,
    botId: acc.botId,
    userId: acc.userId,
    baseUrl: acc.baseUrl,
    label: label || prevLabel || key, // 重登不带 --label 时保留原别名，避免一次扫码把用户起的名字改回 key
  });
  if (acc.userId) addAllowFrom(acc.userId, dest); // 配对：扫码登录者自动授权
  return {
    key,
    msg: `已登录：key=${key}  label=${meta.label}  botId=${acc.botId}\n目录：${dest}${existed ? "（已并入现有账号，会话与白名单保留）" : ""}`,
    // 目录存在但注册表里没有（比如接管来的目录）：对用户来说也是新登记账号。
    created: !existed || !prevLabel,
    firstAccount,
    previousDefault,
    isDefault: getDefaultKey() === key,
  };
}

function accountLabel(key: string | undefined): string {
  if (!key) return "（无）";
  const meta = listAccounts().find((a) => a.key === key);
  return meta && meta.label !== key ? `${key}（${meta.label}）` : key;
}

/** 登录后处理默认账号：首个自动默认、第二+新账号询问、--default/--no-default 显式指定。 */
export async function handleDefaultAccountAfterLogin(
  info: FinalizeStagingResult,
  choice: "yes" | "no" | undefined,
  deps: LoginCliDeps,
): Promise<void> {
  const who = accountLabel(info.key);
  const current = accountLabel(info.previousDefault);
  if (choice === "yes") {
    if (!info.isDefault) setDefaultKey(info.key);
    print(`已将 ${who} 设为默认账号。\n${DEFAULT_ACCOUNT_EFFECTS}`);
    return;
  }
  if (choice === "no") {
    if (info.created && info.firstAccount && info.isDefault) {
      print(`这是首个账号，已自动设为默认账号：${who}（不能留空）。\n${DEFAULT_ACCOUNT_EFFECTS}`);
    } else {
      print(`默认账号保持为 ${current}。\n${DEFAULT_ACCOUNT_EFFECTS}`);
    }
    return;
  }
  if (info.isDefault) {
    const why =
      info.created && info.firstAccount ? "首个账号已自动设为默认账号" : "当前账号是默认账号";
    print(`${why}：${who}。\n${DEFAULT_ACCOUNT_EFFECTS}`);
    return;
  }
  // 已存在且不是默认账号：重登别的号，不打扰。
  if (!info.created) return;
  const question = `当前默认账号是 ${current}。要把刚登录的 ${who} 设为默认账号吗？[y/N]`;
  const interactive = deps.interactive
    ? deps.interactive()
    : !!process.stdin.isTTY && !!process.stdout.isTTY;
  if (interactive) {
    let yes = false;
    try {
      if (deps.confirmDefault) yes = await deps.confirmDefault(question);
      else {
        const { createInterface } = await import("node:readline/promises");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const answer = (await rl.question(`${question} `)).trim().toLowerCase();
          yes = answer === "y" || answer === "yes" || answer === "是";
        } finally {
          rl.close();
        }
      }
    } catch {
      yes = false;
    }
    if (yes) {
      setDefaultKey(info.key);
      print(`已将 ${who} 设为默认账号。\n${DEFAULT_ACCOUNT_EFFECTS}`);
    } else {
      print(
        `默认账号保持为 ${current}。要修改可运行：wemind set-default ${info.key}\n${DEFAULT_ACCOUNT_EFFECTS}`,
      );
    }
    return;
  }
  print(
    `${question} 当前不是交互式终端，默认账号保持为 ${current}。要修改可运行：wemind set-default ${info.key}\n${DEFAULT_ACCOUNT_EFFECTS}`,
  );
}

/** 一条命令完成扫码登录：自刷新二维码 + 终端码 + 自动开图 + 自动登记（→ 可选自动启动）。 */
export async function cmdLogin(
  label: string | undefined,
  autoStart: boolean,
  runner: string | undefined,
  deps: LoginCliDeps,
  defaultChoice?: "yes" | "no",
): Promise<void> {
  const staging = createLoginStagingDir();
  try {
    await loginInto(staging, label, autoStart, runner, deps, defaultChoice);
  } finally {
    // 归档成功时目录已被 rename 走（这里是空操作）；超时/Ctrl+C/失败时清掉二维码与临时凭证。
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

async function loginInto(
  staging: string,
  label: string | undefined,
  autoStart: boolean,
  runner: string | undefined,
  deps: LoginCliDeps,
  defaultChoice?: "yes" | "no",
): Promise<void> {
  const png = path.join(staging, "login-code.png");
  const overall = Date.now() + 15 * 60 * 1000;
  let code = "";
  let opened = false;

  const refresh = async (): Promise<void> => {
    const qr = await fetchQRCode(BASE);
    code = qr.qrcode;
    saveQrState(
      { qrcode: qr.qrcode, qrcodeUrl: qr.qrcode_img_content, createdAt: Date.now() },
      staging,
    );
    // PNG 自己编码（core/qr.ts）：登录路径只在这里画码，不需要额外依赖。
    fs.writeFileSync(png, qrPng(qr.qrcode_img_content, { size: 480 }));
    // 半块字符：一个字符装上下两个模块，宽高各约为整块渲染器的一半（面积约 1/4）；否则登录码会大到一屏放不下（字体比例可能让它偏长方形，PNG 始终是正方形）。
    const term = qrTerminal(qr.qrcode_img_content);
    print("\n用要登录的微信扫下面的二维码（过期会自动刷新）：\n");
    print(term);
    print("图片(已自动打开): " + png);
    print("链接: " + qr.qrcode_img_content + "\n");
    if (!opened) {
      openFile(png);
      opened = true;
    }
  };

  await refresh();
  print("等待扫码确认…（最多 15 分钟，Ctrl+C 取消）");
  while (Date.now() < overall) {
    let s;
    try {
      s = await pollQRStatus(BASE, code);
    } catch {
      await sleep(2000);
      continue;
    }
    if (s.status === "confirmed") {
      if (!s.bot_token || !s.ilink_bot_id || !s.ilink_user_id)
        throw new Error("confirmed 但数据不全");
      // 走 core 的 saveAccountTo：POSIX 600 + Windows 一次性明文告警。
      // 之前这里是裸 writeFileSync，导致「凭证受权限保护」的安全承诺在 CLI 登录路径上不成立。
      saveAccountTo(staging, {
        botToken: s.bot_token,
        botId: s.ilink_bot_id,
        userId: s.ilink_user_id,
        baseUrl: s.baseurl ?? BASE,
        savedAt: Date.now(),
      });
      clearSessionPause(s.ilink_bot_id);
      await notifyStart({ baseUrl: s.baseurl ?? BASE, token: s.bot_token }).catch(() => {});
      for (const f of ["login-code.png", "qrcode.png", "qr_login.json"]) {
        try {
          fs.unlinkSync(path.join(staging, f));
        } catch {
          /* ignore */
        }
      }
      print("\n登录成功，正在登记…");
      const info = finalizeStaging(staging, label);
      print(info.msg);
      await handleDefaultAccountAfterLogin(info, defaultChoice, deps);
      await unpauseIfRunning(info.key);
      if (autoStart) {
        const r = deps.startDaemon(info.key, runner);
        if (r.already) print(r.msg);
        else if (r.ok) print(`已启动 daemon（账号 ${info.key}）。`);
        else console.error(`启动 daemon 失败（账号 ${info.key}），原因见上方输出。`);
      } else {
        print(`启动：wemind start ${info.key}`);
      }
      return;
    }
    if (s.status === "expired") {
      print("二维码过期，自动刷新…");
      await refresh();
      continue;
    }
    if (
      s.status === "need_verifycode" ||
      s.status === "verify_code_blocked" ||
      s.status === "scaned_but_redirect" ||
      s.status === "binded_redirect"
    )
      throw new Error(loginUnsupportedHint(s.status, s.redirect_host));
    await sleep(1500);
  }
  throw new Error("超时（15 分钟）未完成登录");
}

/** 登录成功后让**正在运行的** daemon 解除 -14 冷却（`clearSessionPause` 是进程内状态，CLI 自己清不到它）。 */
async function unpauseIfRunning(key: string): Promise<void> {
  if (!bridgeReady(key)) return;
  try {
    await viaBridge(key, { kind: "session.unpause" });
  } catch {
    /* 尽力而为：daemon 忙/正在退出/旧版本不认识，都不影响登录本身 */
  }
}
