package ai.openox.ox.diagnostics

import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner

val LogFile.flushObserver: DefaultLifecycleObserver
    get() = object : DefaultLifecycleObserver {
        override fun onStop(owner: LifecycleOwner) = flush()
    }
