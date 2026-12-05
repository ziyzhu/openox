package ai.openox.ox.diagnostics

import android.app.ActivityManager
import android.content.Context

fun ProcessStats.availableMemoryMB(context: Context): Double {
    val info = ActivityManager.MemoryInfo()
    context.getSystemService(ActivityManager::class.java)?.getMemoryInfo(info) ?: return 0.0
    return info.availMem / 1_048_576.0
}
