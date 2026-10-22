import { useMutation } from "@tanstack/react-query";
import { useEnv } from "../../context";
import { adminMessages as t } from "../../i18n/messages";

export function TestButton({ cid }: { cid: string }) {
  const { api } = useEnv();
  const test = useMutation({ mutationFn: () => api.testConnection(cid) });
  return (
    <div className="card">
      <p className="form-actions">
        <button type="button" onClick={() => test.mutate()} disabled={test.isPending}>
          {test.isPending ? t.testing : t.testButton}
        </button>
        <span className="muted">{t.testNote}</span>
      </p>
      {test.isSuccess ? (
        <p data-testid="test-result" className={test.data.ok ? "state-ok" : "state-error"} role="status">
          {test.data.ok ? t.testOk : t.testFail}
          {` · ${test.data.latencyMs}ms`}
          {test.data.ok && test.data.serverVersion ? ` · ${test.data.serverVersion}` : ""}
          {test.data.ok ? "" : ` · ${test.data.message}`}
        </p>
      ) : null}
      {test.isError ? (
        <p data-testid="test-result" role="alert" className="state-error">
          {t.testError}
        </p>
      ) : null}
    </div>
  );
}
