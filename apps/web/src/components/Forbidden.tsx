import { messages } from "../i18n/messages";

export function Forbidden() {
  return (
    <p role="alert" className="state state-error">
      {messages.forbidden}
    </p>
  );
}
