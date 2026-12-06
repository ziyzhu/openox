package ai.openox.ox.android

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

class ScheduleWork(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result {
        OxLog.info("schedule.work.started")
        val host = LocalHost.shared(applicationContext) ?: return Result.success()
        host.scheduler.refresh()
        host.scheduler.awaitIdle()
        return Result.success()
    }

    companion object {
        private const val NAME = "ox.schedules"

        fun enqueue(context: Context, delayMs: Long) {
            val request = OneTimeWorkRequestBuilder<ScheduleWork>().setInitialDelay(delayMs, TimeUnit.MILLISECONDS).build()
            WorkManager.getInstance(context).enqueueUniqueWork(NAME, ExistingWorkPolicy.REPLACE, request)
        }
    }
}
