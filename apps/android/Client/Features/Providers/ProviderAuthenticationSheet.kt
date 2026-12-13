package ai.openox.ox.client.features.providers

import ai.openox.ox.runtime.modelproviders.ModelProviders

object ProviderCredentialEntry {
    class CredentialRequired : IllegalArgumentException("A credential is required")

    fun save(value: String, providerId: String, providers: ModelProviders) {
        val credential = value.trim()
        if (credential.isEmpty()) throw CredentialRequired()
        providers.setKey(providerId, credential)
    }
}
