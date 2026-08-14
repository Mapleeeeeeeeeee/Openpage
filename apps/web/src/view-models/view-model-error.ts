import { ApiError } from "../api/site-api.js";

const CONNECTION_ERROR_MESSAGE = "無法連線至伺服器";
const UNEXPECTED_ERROR_MESSAGE = "發生未預期的錯誤";

export type ViewModelError = {
  message: string;
  originalError: unknown;
};

export function toViewModelError(error: unknown): ViewModelError {
  if (error instanceof ApiError) {
    return { message: error.message, originalError: error };
  }
  if (error instanceof TypeError) {
    return { message: CONNECTION_ERROR_MESSAGE, originalError: error };
  }
  return { message: UNEXPECTED_ERROR_MESSAGE, originalError: error };
}
