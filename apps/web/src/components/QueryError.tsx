import { ApiRequestError } from "../api/http";
import { messages } from "../i18n/messages";

interface Props {
  error: unknown;
  onRetry?: () => void;
  /** Message for a 404 (differs by screen). */
  notFound?: string;
}

/** One place that maps API failures to the state messages of the spec. 401 renders nothing: the global handler redirects. */
export function QueryError({ error, onRetry, notFound = messages.notFoundOrNoAccess }: Props) {
  if (error instanceof ApiRequestError) {
    if (error.status === 401) {
      return null;
    }
    if (error.status === 404) {
      return <p role="alert" className="state state-error">{notFound}</p>;
    }
    if (error.status === 403) {
      return <p role="alert" className="state state-error">{messages.forbidden}</p>;
    }
  }
  const network = error instanceof ApiRequestError && error.code === "NETWORK";
  return (
    <div role="alert" className="state state-error">
      <p>{messages.loadFailed}</p>
      {network ? <p className="muted">{messages.loadFailedNetwork}</p> : null}
      {onRetry ? (
        <button type="button" onClick={onRetry}>
          {messages.retry}
        </button>
      ) : null}
    </div>
  );
}

export function Loading() {
  return <p className="state muted">{messages.loading}</p>;
}

export const isStatus = (error: unknown, status: number): boolean => error instanceof ApiRequestError && error.status === status;
