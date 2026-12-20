import providerDefinitionSchema from "../../../shared/Runtime/ModelProviders/provider-definition.schema.json" with { type: "json" };

export const OxProviders = {
  schema: providerDefinitionSchema as unknown,
  fragments: { "ox.provider.schema": `() => (${JSON.stringify(providerDefinitionSchema)})` } as Record<string, string>,
};
