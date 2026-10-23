// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Logo } from "../src/components/Logo";

describe("Logo component", () => {
  it("renders the SVG symbol with default attributes", () => {
    const { container } = render(<Logo />);
    const svg = container.querySelector("svg");
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 48 48");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
  });

  it("applies custom size to the icon", () => {
    const { container } = render(<Logo size={36} />);
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("width")).toBe("36");
    expect(svg?.getAttribute("height")).toBe("36");
  });

  it("renders wordmark text when showWordmark is true", () => {
    render(<Logo showWordmark />);
    expect(screen.getByText("GPTDBA")).toBeTruthy();
    expect(screen.getByText("METADATA HUB")).toBeTruthy();
  });

  it("applies custom className", () => {
    const { container } = render(<Logo className="custom-logo" />);
    const el = container.firstElementChild as HTMLElement;
    expect(el?.classList.contains("custom-logo")).toBe(true);
  });
});
