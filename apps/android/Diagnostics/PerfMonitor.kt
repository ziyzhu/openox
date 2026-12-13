package ai.openox.ox.diagnostics

import ai.openox.ox.BuildConfig
import ai.openox.ox.runtime.durable.AgentRuntime
import android.content.BroadcastReceiver
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.os.PowerManager
import android.os.SystemClock
import java.io.File
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

fun thermalName(status: Int): String = when (status) {
    PowerManager.THERMAL_STATUS_NONE -> "nominal"
    PowerManager.THERMAL_STATUS_LIGHT -> "fair"
    PowerManager.THERMAL_STATUS_MODERATE -> "fair"
    PowerManager.THERMAL_STATUS_SEVERE -> "serious"
    PowerManager.THERMAL_STATUS_CRITICAL, PowerManager.THERMAL_STATUS_EMERGENCY, PowerManager.THERMAL_STATUS_SHUTDOWN -> "critical"
    else -> "unknown"
}

object ProcessStats {
    data class Sample(val cpuPercent: Double, val footprintMB: Double, val virtualMB: Double, val availableMB: Double, val threadCount: Int) {
        val line: String
            get() {
                val avail = if (availableMB > 0) " avail=${availableMB.toInt()}MB" else ""
                return "cpu=${cpuPercent.toInt()}% mem=${footprintMB.toInt()}MB virt=${virtualMB.toInt()}MB$avail threads=$threadCount"
            }
    }

    private var lastCpuMs = 0L
    private var lastWallMs = 0L

    @Synchronized
    fun sample(context: Context): Sample {
        val status = File("/proc/self/status").takeIf { it.canRead() }?.readLines().orEmpty()
        fun field(name: String) = status.firstOrNull { it.startsWith("$name:") }?.substringAfter(':')?.trim()?.substringBefore(' ')?.toLongOrNull() ?: 0L
        val cpuMs = android.os.Process.getElapsedCpuTime()
        val wallMs = SystemClock.elapsedRealtime()
        val cpu = if (lastWallMs == 0L || wallMs == lastWallMs) 0.0 else (cpuMs - lastCpuMs) * 100.0 / (wallMs - lastWallMs)
        lastCpuMs = cpuMs
        lastWallMs = wallMs
        return Sample(cpu, field("VmRSS") / 1024.0, field("VmSize") / 1024.0, availableMemoryMB(context), field("Threads").toInt())
    }
}

object PerfMonitor {
    private const val SAMPLE_INTERVAL_MS = 2_000L
    private const val HEARTBEAT_INTERVAL_MS = 600_000L
    private const val CPU_DELTA_PERCENT = 10.0
    private const val MEM_DELTA_MB = 50.0

    private var task: Job? = null
    private var lastLogged: ProcessStats.Sample? = null
    private var lastLoggedAt = 0L

    @Synchronized
    fun start(context: Context) {
        if (task != null) return
        val application = context.applicationContext
        val power = application.getSystemService(PowerManager::class.java)
        val memory = android.app.ActivityManager.MemoryInfo().also { application.getSystemService(android.app.ActivityManager::class.java).getMemoryInfo(it) }
        OxLog.info(
            "App.launch", "launch" to OxLog.launchID, "version" to BuildConfig.VERSION_NAME, "build" to BuildConfig.VERSION_CODE,
            "host" to ai.openox.ox.platform.Device.HOST_KIND, "mode" to ai.openox.ox.platform.Device.hostMode,
            "os" to "Android_${android.os.Build.VERSION.RELEASE}_(SDK_${android.os.Build.VERSION.SDK_INT})", "machine" to android.os.Build.MODEL.replace(' ', '_'),
            "cores" to Runtime.getRuntime().availableProcessors(), "memoryMB" to memory.totalMem / 1_048_576,
            "thermal" to thermalName(power.currentThermalStatus), "lowPower" to power.isPowerSaveMode,
        )
        watchMemoryPressure(application)
        watchProcessInfo(application, power)
        task = CoroutineScope(SupervisorJob() + Dispatchers.Default).launch {
            while (isActive) {
                tick(application)
                delay(SAMPLE_INTERVAL_MS)
            }
        }
    }

    private fun tick(context: Context) {
        val sample = ProcessStats.sample(context)
        if (!shouldLog(sample)) return
        lastLogged = sample
        lastLoggedAt = SystemClock.elapsedRealtime()
        OxLog.info("perf.sample", "stats" to "${sample.line} ${AgentRuntime.drainLoad().line}")
    }

    private fun shouldLog(sample: ProcessStats.Sample): Boolean {
        val last = lastLogged ?: return true
        if (SystemClock.elapsedRealtime() - lastLoggedAt >= HEARTBEAT_INTERVAL_MS) return true
        return abs(sample.cpuPercent - last.cpuPercent) >= CPU_DELTA_PERCENT || abs(sample.footprintMB - last.footprintMB) >= MEM_DELTA_MB
    }

    private fun watchProcessInfo(context: Context, power: PowerManager) {
        power.addThermalStatusListener(context.mainExecutor) { status ->
            val name = thermalName(status)
            if (status >= PowerManager.THERMAL_STATUS_SEVERE) OxLog.warning("perf.thermal", "state" to name) else OxLog.info("perf.thermal", "state" to name)
        }
        context.registerReceiver(object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                OxLog.info("perf.powerState", "lowPower" to power.isPowerSaveMode)
            }
        }, IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED))
    }

    private fun watchMemoryPressure(context: Context) {
        context.registerComponentCallbacks(object : ComponentCallbacks2 {
            override fun onTrimMemory(level: Int) {
                if (level < ComponentCallbacks2.TRIM_MEMORY_BACKGROUND) return
                OxLog.warning("perf.memoryPressure", "level" to "warning", "stats" to ProcessStats.sample(context).line)
            }

            override fun onConfigurationChanged(newConfig: Configuration) = Unit

            @Deprecated("Deprecated in Java")
            override fun onLowMemory() = Unit
        })
    }
}
