package ai.openox.ox.runtime.services.web

internal suspend fun BrowserPages.withNavigationPage(page: BrowserSession, label: String, command: NavigationCommand, timeoutMs: Long = BrowserPages.NAVIGATION_MS): String? =
    actionScheduler.schedule(page, "ox.web.browser.$label", kind = ServiceActionScheduler.WorkKind.Navigation) { current ->
        performNavigation(current, command, label, timeoutMs)
    }

internal suspend fun BrowserPages.navigate(page: BrowserSession, url: String, timeoutMs: Long = BrowserPages.NAVIGATION_MS): String? =
    withNavigationPage(page, "load", NavigationCommand.Load(url), timeoutMs)

internal suspend fun BrowserPages.reload(page: BrowserSession, fromOrigin: Boolean = false, timeoutMs: Long = BrowserPages.NAVIGATION_MS): String? =
    withNavigationPage(page, "reload", NavigationCommand.Reload(fromOrigin), timeoutMs)

internal suspend fun BrowserPages.goBack(page: BrowserSession, timeoutMs: Long = BrowserPages.NAVIGATION_MS): String? =
    withNavigationPage(page, "back", NavigationCommand.Back, timeoutMs)

internal suspend fun BrowserPages.goForward(page: BrowserSession, timeoutMs: Long = BrowserPages.NAVIGATION_MS): String? =
    withNavigationPage(page, "forward", NavigationCommand.Forward, timeoutMs)
