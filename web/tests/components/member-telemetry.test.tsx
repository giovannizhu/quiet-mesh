import { render, screen, waitFor } from "@testing-library/react";
import { MockApiClient, mockNetworkContext } from "@/api/mock-client";
import { ConsoleScreen } from "@/components/console-screen";
import { AppProviders } from "@/components/providers";

function renderConsole(api: MockApiClient) {
  return render(
    <AppProviders api={{ frontend: () => api }}>
      <ConsoleScreen networkId={mockNetworkContext.networkId} context={mockNetworkContext} />
    </AppProviders>,
  );
}

describe("member telemetry in the console", () => {
  it("shows Online since and Direct / Relayed when the backend declares member telemetry", async () => {
    renderConsole(new MockApiClient());

    expect(await screen.findByRole("columnheader", { name: "上线于" })).toBeInTheDocument();
    expect(screen.getByRole("table")).toHaveTextContent("直连");
  });

  it("hides them without an error when the backend does not declare member telemetry", async () => {
    const api = new MockApiClient("legacy-backend");
    const capabilities = vi.spyOn(api, "capabilities");
    renderConsole(api);

    expect(await screen.findByRole("table")).toBeInTheDocument();
    await waitFor(() => expect(capabilities).toHaveBeenCalled());
    expect(screen.queryByRole("columnheader", { name: "上线于" })).not.toBeInTheDocument();
    expect(screen.getByRole("table")).not.toHaveTextContent("直连");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
