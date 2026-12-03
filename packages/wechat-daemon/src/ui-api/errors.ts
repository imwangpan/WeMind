/** UI API 的受控错误：服务层只抛这个，HTTP 层统一转成 JSON。 */
export class UiApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UiApiError";
  }
}
