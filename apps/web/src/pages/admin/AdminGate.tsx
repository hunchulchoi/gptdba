import { Outlet } from "react-router";
import { Forbidden } from "../../components/Forbidden";
import { Loading } from "../../components/QueryError";
import { useMe } from "../../queries";

/** `/admin/*`: system admins only. Nothing below is rendered (so nothing is fetched) for anyone else. */
export function AdminGate() {
  const me = useMe();
  if (me.isPending) {
    return <Loading />;
  }
  if (!me.data?.user.isSystemAdmin) {
    return <Forbidden />;
  }
  return <Outlet />;
}
