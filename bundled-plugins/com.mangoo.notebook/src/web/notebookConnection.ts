import { CoreApiError } from "@mangoo/web/plugin-host";

export function isTemporaryCoreFailure(cause: unknown) {
  return cause instanceof TypeError || (cause instanceof CoreApiError &&
    (cause.status === 408 || cause.status === 429 || cause.status >= 500));
}
