package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.runtime.vm.OxFunction

/** The ox.provider namespace, as iOS OxProviders. ox.provider.schema is answered inside the VM. */
object OxProviders : OxFunction("provider", listOf(
    "ox.provider.list", "ox.provider.default", "ox.provider.get", "ox.provider.models", "ox.provider.generate", "ox.provider.validate",
    "ox.provider.save", "ox.provider.delete", "ox.provider.authenticate", "ox.provider.deauthenticate",
))
