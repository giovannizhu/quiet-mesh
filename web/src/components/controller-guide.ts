// The Controller setup guide in the project's public repository. Every link from the console
// to the guide comes from here, so the URL and its troubleshooting anchor live in one place.
export const CONTROLLER_GUIDE_URL = "https://github.com/giovannizhu/quiet-mesh/blob/main/docs/controller-setup.md";

export const CONTROLLER_TROUBLESHOOTING_URL = `${CONTROLLER_GUIDE_URL}#troubleshooting`;

// Docker deployment: creates a Network on the co-located Controller. The placeholders are
// for the Admin to fill in, so the command is shown as is in every locale.
export const DOCKER_CREATE_NETWORK_COMMAND =
  "docker compose exec quiet-mesh node /app/server.mjs create-network --name <name> --subnet <ipv4-subnet>";
