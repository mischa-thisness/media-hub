package dev.mediahub.android

import android.app.Application

class MediaHubApp : Application() {
  lateinit var configStore: HubConfigStore
    private set
  lateinit var meshManager: HubMeshManager
    private set
  lateinit var localProxy: LocalHubProxyServer
    private set

  override fun onCreate() {
    super.onCreate()
    configStore = HubConfigStore(this)
    meshManager = HubMeshManager(configStore)
    localProxy = LocalHubProxyServer(meshManager)
    localProxy.start()
  }

  override fun onTerminate() {
    localProxy.stop()
    super.onTerminate()
  }
}
