package ai.openox.ox.runtime.modelproviders

import kotlinx.serialization.Serializable

@Serializable
data class BundledProviderDefinition(val definition: ProviderDefinition, val presentation: ProviderPresentation = ProviderPresentation(), val discovery: ProviderModelDiscovery? = null)
