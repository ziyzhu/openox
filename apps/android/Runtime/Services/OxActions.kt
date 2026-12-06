package ai.openox.ox.runtime.services

import ai.openox.ox.runtime.vm.OxFunction

/** ox.service.invoke, as iOS OxActions. */
object OxActions : OxFunction("service", listOf("ox.service.invoke"))
