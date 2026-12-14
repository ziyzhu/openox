package ai.openox.ox.runtime.rpc

import kotlinx.serialization.Serializable

object ProfileProtocol {
    const val contractVersion = 5

    enum class Method(val rawValue: String) {
        Describe("profile.describe"),
        InspectProfile("profile.inspect"),
        UpdateProfile("profile.update"),
        ListFolderGrants("files.list"),
        MountFolder("files.mount"),
        AssignFolder("files.assign"),
        UnmountFolder("files.unmount"),
        DownloadFile("files.download"),
        ListRepositories("repositories.list"),
        ConnectRepositoryFolder("repositories.connectFolder"),
        DisconnectRepositoryFolder("repositories.disconnectFolder"),
        DurableStorage("debug.durable.storage"),
        DurableConversation("debug.durable.conversation"),
        InvokeAction("services.invoke"),
        Evaluate("services.evaluate"),
        ReloadService("services.reload"),
        RefreshServiceAuth("services.refreshAuth"),
        ListServices("services.list"),
        SyncServices("services.sync"),
        ListConversations("conversations.list"),
        GetConversation("conversations.get"),
        OpenConversation("conversations.open"),
        RespondConversation("conversations.respond"),
        NewConversation("conversations.new"),
        SendConversation("conversations.send"),
        StopConversation("conversations.stop"),
        ViewConversation("conversations.view"),
        ConversationUsage("conversations.usage"),
        RenameConversation("conversations.rename"),
        PinConversation("conversations.pin"),
        DeleteConversation("conversations.delete"),
        BranchConversation("conversations.branch"),
        RetryFailedConversation("conversations.retryFailed"),
        EditConversation("conversations.edit"),
        CancelQueuedConversation("conversations.cancelQueued"),
        ConversationRepositoryStatus("conversations.repositoryStatus"),
        ConversationRepositoryDiff("conversations.repositoryDiff"),
        ConversationRepositorySwitch("conversations.repositorySwitch"),
        SetConversationServices("conversations.setServices"),
        SetConversationModel("conversations.setModel"),
        ListSkills("skills.list"),
        ListProviders("providers.list"),
        ListAgents("agents.list"),
        AddAgent("agents.add"),
        RemoveAgent("agents.remove"),
        ListAgentConversations("agents.conversations"),
        GetLogs("logs.list"),
        GetComposerFormatting("debug.composer.formatting"),
        RepositoryGate("debug.repositories.saveGate"),
        VmInspect("vm.inspect"),
        VmFunctions("vm.functions"),
        VmCall("vm.call"),
        VmEval("vm.eval"),
        BootstrapFiles("debug.artifacts.bootstrap"),
        WriteFile("debug.artifacts.write"),
        ExportWebsiteData("debug.websiteData.export"),
        RestoreWebsiteData("debug.websiteData.restore"),
        SetKey("debug.providers.setKey"),
        SetRegion("debug.region.set"),
        SetAttachedService("debug.conversations.attachServices"),
        SetComposerDraft("debug.composer.setDraft"),
        SetComposerMarkedText("debug.composer.setMarkedText"),
        SetPasteboardImage("debug.pasteboard.setImage"),
        SetPasteboardRichText("debug.pasteboard.setRichText"),
        StageSharedNote("debug.share.stageNote"),
        SetEditDraft("debug.conversation.setEditDraft"),
    }

    @Serializable
    data class RespondConversationRequest(val conversationId: String? = null, val promptId: String, val answer: String)

    @Serializable
    data class SetKeyRequest(val providerId: String, val key: String? = null)

    @Serializable
    data class SetRegionRequest(val region: String)

    @Serializable
    data class BootstrapFilesRequest(val artifacts: List<BootstrapFileInput>)

    @Serializable
    data class BootstrapFileInput(val name: String, val data: String)

    @Serializable
    data class WriteFileRequest(val name: String, val data: String)
}
