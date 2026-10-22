import { InMemoryOverlayRepository, describeOverlayRepositoryContract } from "../src/testing";

describeOverlayRepositoryContract("InMemory", () => ({ repo: new InMemoryOverlayRepository() }));
