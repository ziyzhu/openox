package ai.openox.ox.runtime.services.web

import ai.openox.ox.runtime.vm.OxFunction

/** ox.web.fetch and the ox.web.browser namespace, as iOS OxWeb. */
object OxWeb : OxFunction("web", listOf(
    "ox.web.fetch", "ox.web.browser.newPage", "ox.web.browser.goto", "ox.web.browser.reload", "ox.web.browser.goBack", "ox.web.browser.goForward",
    "ox.web.browser.waitForURL", "ox.web.browser.frames", "ox.web.browser.evaluate", "ox.web.browser.snapshot", "ox.web.browser.showPage",
    "ox.web.browser.close", "ox.web.browser.pages", "ox.web.browser.screenshot", "ox.web.browser.pdf", "ox.web.browser.events",
    "ox.web.browser.waitForEvent", "ox.web.browser.readEventBody", "ox.web.browser.addInitScript",
))
