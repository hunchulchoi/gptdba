// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AdapterIcon } from "../src/components/AdapterIcon";

describe("AdapterIcon", () => {
  it.each(["oracle", "postgres", "mariadb", "other"])("renders a decorative svg for %s", (id) => {
    const { container } = render(<AdapterIcon adapterId={id} />);
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(svg?.getAttribute("data-adapter")).toBe(id);
  });
});
