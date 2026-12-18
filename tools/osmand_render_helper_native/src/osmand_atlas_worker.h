#pragma once

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <future>
#include <functional>
#include <memory>
#include <mutex>
#include <queue>
#include <stdexcept>
#include <thread>
#include <type_traits>
#include <utility>

#include <QByteArray>
#include <QString>
#include <QStringList>

class OsmAndAtlasRenderService;
enum class OsmAndAtlasRenderMode;

class OsmAndAtlasWorker final
{
public:
    struct RenderResult
    {
        bool success = false;
        QByteArray rgba;
        int width = 0;
        int height = 0;
        int stride = 0;
        QString alphaDiagnostics;
        QString errorMessage;
    };

    OsmAndAtlasWorker();
    ~OsmAndAtlasWorker();

    OsmAndAtlasWorker(const OsmAndAtlasWorker&) = delete;
    OsmAndAtlasWorker& operator=(const OsmAndAtlasWorker&) = delete;

    // These two operations are restricted to the QGuiApplication thread.
    bool createSurface(QString& errorMessage);
    bool destroySurface(QString& errorMessage);

    // OsmAnd Core runtime lifetime is managed on the Qt application thread.
    // Renderer objects and OpenGL operations are serialized on one persistent worker thread.
    bool initialize(
        const QString& resourcesRoot,
        const QString& styleFile,
        const QStringList& obfFiles,
        int width,
        int height,
        QString& errorMessage);
    bool resize(int width, int height, QString& errorMessage);
    bool setActiveObfMaps(const QStringList& obfFiles, QString& errorMessage);
    bool setActiveObfMap(const QString& obfFile, QString& errorMessage);
    bool setRenderMode(OsmAndAtlasRenderMode mode, QString& errorMessage);
    RenderResult render(double longitude, double latitude, double zoom, int timeoutMs = 30000,
        double detailZoom = 0.0, int outputWidth = 0, int outputHeight = 0);
    void shutdownRenderer();
    void shutdown();
    int shutdownStage() const;
    int serviceShutdownStage() const;
    int runStage() const;
    int entryStage() const;
    std::size_t queuedTaskCount() const;
    int nativeThreadWaitState();
    unsigned long nativeThreadExitCode();
    unsigned long nativeThreadId();

private:
    template <typename Result, typename Function>
    Result invoke(Function&& function)
    {
        auto task = std::make_shared<std::packaged_task<Result()>>(
            std::forward<Function>(function));
        auto future = task->get_future();
        {
            std::lock_guard<std::mutex> lock(_queueMutex);
            if (_stopping)
                throw std::runtime_error("Atlas worker is stopping");
            _tasks.emplace([task]() { (*task)(); });
        }
        _queueCondition.notify_one();
        return future.get();
    }

    void run();

    std::unique_ptr<OsmAndAtlasRenderService> _service;
    mutable std::mutex _queueMutex;
    std::condition_variable _queueCondition;
    std::queue<std::function<void()>> _tasks;
    std::thread _thread;
    bool _stopping = false;
    bool _started = false;
    bool _coreRuntimeAcquired = false;
    std::atomic<int> _shutdownStage{0};
    std::atomic<int> _runStage{0};
    std::atomic<int> _entryStage{0};
};
