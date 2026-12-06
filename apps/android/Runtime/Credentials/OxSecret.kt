package ai.openox.ox.runtime.credentials

import ai.openox.ox.runtime.vm.OxFunction

/** The ox.secret namespace, as iOS OxSecret. */
object OxSecret : OxFunction("secret", listOf("ox.secret.list", "ox.secret.add", "ox.secret.delete"))
