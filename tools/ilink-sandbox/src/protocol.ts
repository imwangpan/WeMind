/**
 * 假服务端的返回体常量。
 *
 * 全部取自真实账号实测（2026-12-05，见 `docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md`）：
 * 少一个字段都和线上不一样——尤其 `-14` 与 `-2` 的 errmsg 是固定串，daemon 侧的处理分支正是按这几个码分流。
 */

/** 会话类错误：缺 Authorization、错 token、真过期，返回都一样（实测 `errcode:-14, errmsg:"session timeout"`）。 */
export const SESSION_TIMEOUT = { errcode: -14, errmsg: "session timeout" } as const;

/** 发送失败：超限与「token 认不出」返回一字不差（实测 `ret:-2, errmsg:"prepare failed"`）。 */
export const PREPARE_FAILED = { ret: -2, errmsg: "prepare failed" } as const;

/** 游标无效：实测只有 `ret:-1`，**没有** errmsg、没有 errcode。 */
export const INVALID_CURSOR = { ret: -1 } as const;

/** getconfig 的 typing_ticket：客户端只要拿到非空值就会带上，不校验内容。 */
export const TYPING_TICKET = "sandbox-typing-ticket";

/** 媒体上传未实现时的返回；借 `-2` 让调用方走「失败」分支而不是假装成功。 */
export const MEDIA_UNSUPPORTED = {
  ret: -2,
  errmsg: "sandbox: media upload not implemented",
} as const;
