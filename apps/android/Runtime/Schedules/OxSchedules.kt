package ai.openox.ox.runtime.schedules

import ai.openox.ox.runtime.vm.OxFunction

/** The ox.schedule namespace, as iOS OxSchedules. */
object OxSchedules : OxFunction("schedule", listOf(
    "ox.schedule.list", "ox.schedule.create", "ox.schedule.delete", "ox.schedule.enable", "ox.schedule.run", "ox.schedule.complete",
))
