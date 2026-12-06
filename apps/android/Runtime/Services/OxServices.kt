package ai.openox.ox.runtime.services

import ai.openox.ox.runtime.vm.OxFunction

/** The ox.service namespace other than invoke, as iOS OxServices. */
object OxServices : OxFunction("service", listOf(
    "ox.service.list", "ox.service.inspect", "ox.service.validate", "ox.service.create", "ox.service.update", "ox.service.delete",
    "ox.service.attach", "ox.service.detach", "ox.service.listAttached",
))
