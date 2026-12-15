/** UI API 的受控错误：服务层只抛这个，HTTP 层统一转成 JSON。 */
export class UiApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** 405 时回给客户端的 Allow 头；其它状态忽略。 */
    readonly allow?: string,
  ) {
    super(message);
    this.name = "UiApiError";
  }
}
