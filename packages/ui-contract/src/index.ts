import type { components } from "./schema.js";

/** OpenAPI 里定义的所有数据模型；这里只做一层短名字导出，避免调用方写 components["schemas"]。 */
export type Overview = components["schemas"]["Overview"];
export type Task = components["schemas"]["Task"];
export type TaskDetail = components["schemas"]["TaskDetail"];
export type TaskStatus = components["schemas"]["TaskStatus"];
export type Logs = components["schemas"]["Logs"];
export type Config = components["schemas"]["Config"];
export type Action = components["schemas"]["Action"];
export type Health = components["schemas"]["Health"];
export type ApiError = components["schemas"]["ApiError"];
export type ErrorResponse = components["schemas"]["ErrorResponse"];
export type Success = components["schemas"]["Success"];
