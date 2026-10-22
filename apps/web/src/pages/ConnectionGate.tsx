import { Outlet } from "react-router";
import { useRouteIds } from "../routeIds";
import { Loading, QueryError } from "../components/QueryError";
import { useConnection } from "../queries";

/** Resolves the connection once for every `/c/:cid/...` screen; 404/403 are shown here, not per screen. */
export function ConnectionGate() {
  const { cid = "" } = useRouteIds();
  const connection = useConnection(cid);
  if (connection.isPending) {
    return <Loading />;
  }
  if (connection.isError) {
    return <QueryError error={connection.error} onRetry={() => void connection.refetch()} />;
  }
  return <Outlet />;
}
