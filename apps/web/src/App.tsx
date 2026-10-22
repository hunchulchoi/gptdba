import { useEffect, useState } from "react";
import { fetchHealth, HealthResult } from "./api/client";

export function App() {
  const [result, setResult] = useState<HealthResult | undefined>();

  useEffect(() => {
    let active = true;
    void fetchHealth().then((r) => {
      if (active) {
        setResult(r);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <main style={{ fontFamily: "system-ui, sans-serif", padding: 24 }}>
      <h1>GPTDBA</h1>
      <p data-testid="status">{describe(result)}</p>
    </main>
  );
}

function describe(result: HealthResult | undefined): string {
  if (!result) {
    return "Checking...";
  }
  if (result.kind === "ok") {
    return "Server status: ok";
  }
  if (result.kind === "degraded") {
    const db = result.health.db;
    return `Server status: degraded (${db.connected ? "db connected" : `db error ${db.error}`})`;
  }
  return `Server status: error (${result.message})`;
}
