import { validateAgainstSchema, type ServiceManifest } from "@openox/protocol/manifest";

const qualifiedName = (manifest: ServiceManifest) => `web:${manifest.domain}:${WebConversationContract.actionID}`;

export const WebConversationContract = {
  actionID: "conversation",

  validateInput(args: unknown, manifest: ServiceManifest) {
    const action = manifest.actions.find(item => item.id === WebConversationContract.actionID);
    if (!action?.inputSchema) throw new Error(`unknown action "${qualifiedName(manifest)}"`);
    const result = validateAgainstSchema(action.inputSchema, args, manifest.$defs);
    if (!result.ok) throw new Error(WebConversationContract.invalidInput(manifest, result.errors));
  },

  invalidInput: (manifest: ServiceManifest, errors: string[]) => `action "${qualifiedName(manifest)}" input is invalid: ${errors.join("; ")}`,

  invalidOutput: (manifest: ServiceManifest, errors: string[]) => `action "${qualifiedName(manifest)}" returned invalid output: ${errors.join("; ")}`,

  requiresApproval: (args: unknown) => (args as { operation?: unknown } | null | undefined)?.operation === "submit",
};
