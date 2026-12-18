import { render, screen } from "@testing-library/react";
import { PublicNetworkList } from "@/components/public-directory-screen";
import { AppProviders } from "@/components/providers";

describe("public multi-network directory", () => {
  it("renders only masked network identifiers and public aliases", () => {
    const networkId = "deadbeef00c0ffee";
    const publicRef = "ExampleRef0123456789ab";

    const { container } = render(
      <AppProviders>
        <PublicNetworkList networks={[{ publicRef, maskedNetworkId: "************ffee" }]} />
      </AppProviders>,
    );

    expect(screen.getByText("************ffee")).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute("href", `/access/${publicRef}`);
    expect(container).not.toHaveTextContent(networkId);
  });

  it("uses one quiet empty state when no active network is listed", () => {
    render(
      <AppProviders>
        <PublicNetworkList networks={[]} />
      </AppProviders>,
    );

    expect(screen.getByText("当前没有可访问的网络。")).toBeInTheDocument();
  });
});
