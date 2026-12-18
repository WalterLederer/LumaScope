#include <OsmAndCore/QtExtensions.h>
#include "osmand_atlas_worker.h"

#include "osmand_atlas_render_service.h"
#include "osmand_core_runtime.h"

#include <exception>
#include <cstdio>
#include <functional>
#include <stdexcept>
#include <windows.h>

#include <QDebug>
#include <QCoreApplication>
#include <QEvent>
#include <QThread>

OsmAndAtlasWorker::OsmAndAtlasWorker()
    : _service(std::make_unique<OsmAndAtlasRenderService>())
{
    _thread = std::thread([this]() {
        _entryStage.store(1, std::memory_order_release);
        try {
            run();
            _entryStage.store(2, std::memory_order_release);
        } catch (...) {
            _entryStage.store(3, std::memory_order_release);
        }
    });
    _started = true;
}

OsmAndAtlasWorker::~OsmAndAtlasWorker()
{
    shutdown();
}

bool OsmAndAtlasWorker::createSurface(QString& errorMessage)
{
    if (!_service) {
        errorMessage = QStringLiteral("Atlas service is unavailable");
        return false;
    }
    return _service->createSurface(errorMessage);
}

bool OsmAndAtlasWorker::destroySurface(QString& errorMessage)
{
    if (_coreRuntimeAcquired) {
        auto* const application = QCoreApplication::instance();
        if (!application || QThread::currentThread() != application->thread()) {
            errorMessage = QStringLiteral("OsmAnd Core must be released on the Qt application thread");
            return false;
        }
    }

    if (_service && !_service->destroySurface(errorMessage))
        return false;

    _service.reset();

    if (_coreRuntimeAcquired) {
        // ObfsCollection_P schedules its QFileSystemWatcher for deferred
        // deletion on OsmAnd's gMainThread. Drain those deletions before
        // ReleaseCore tears down the application-thread host.
        QCoreApplication::sendPostedEvents(nullptr, QEvent::DeferredDelete);
        OsmAndCoreRuntime::instance().release();
        _coreRuntimeAcquired = false;
    }

    errorMessage.clear();
    return true;
}

bool OsmAndAtlasWorker::initialize(
    const QString& resourcesRoot,
    const QString& styleFile,
    const QStringList& obfFiles,
    int width,
    int height,
    QString& errorMessage)
{
    auto* const application = QCoreApplication::instance();
    if (!application || QThread::currentThread() != application->thread()) {
        errorMessage = QStringLiteral("OsmAnd Core must be initialized on the Qt application thread");
        return false;
    }
    if (_coreRuntimeAcquired) {
        errorMessage = QStringLiteral("OsmAnd Core is already acquired by this Atlas worker");
        return false;
    }
    std::fprintf(stderr, "[Atlas init] Core acquire starting\n"); std::fflush(stderr);
    const bool coreAcquired = OsmAndCoreRuntime::instance().acquire(resourcesRoot, errorMessage);
    std::fprintf(stderr, "[Atlas init] Core acquire returned=%d error=%s\n", coreAcquired ? 1 : 0, errorMessage.toUtf8().constData()); std::fflush(stderr);
    if (!coreAcquired)
        return false;
    _coreRuntimeAcquired = true;

    bool initialized = false;
    try {
        std::fprintf(stderr, "[Atlas init] dispatching service initialize to worker thread\n"); std::fflush(stderr);
        initialized = invoke<bool>([this, resourcesRoot, styleFile, obfFiles, width, height, &errorMessage]() {
            std::fprintf(stderr, "[Atlas init] service initialize entered on worker thread\n"); std::fflush(stderr);
            const bool result = _service->initialize(resourcesRoot, styleFile, obfFiles, width, height, errorMessage);
            std::fprintf(stderr, "[Atlas init] service initialize returned=%d error=%s\n", result ? 1 : 0, errorMessage.toUtf8().constData()); std::fflush(stderr);
            return result;
        });
        std::fprintf(stderr, "[Atlas init] worker invoke completed\n"); std::fflush(stderr);
    } catch (const std::exception& exception) {
        errorMessage = QString::fromUtf8(exception.what());
        try {
            invoke<void>([this]() { _service->shutdown(); });
        } catch (...) {
        }
    }

    if (!initialized) {
        // Any ObfsCollection created by a partially completed initialization
        // posts its watcher deletion to the real Qt application thread.
        QCoreApplication::sendPostedEvents(nullptr, QEvent::DeferredDelete);
        OsmAndCoreRuntime::instance().release();
        _coreRuntimeAcquired = false;
    }
    return initialized;
}

bool OsmAndAtlasWorker::resize(int width, int height, QString& errorMessage)
{
    try {
        return invoke<bool>([this, width, height, &errorMessage]() {
            return _service->resize(width, height, errorMessage);
        });
    } catch (const std::exception& exception) {
        errorMessage = QString::fromUtf8(exception.what());
        return false;
    }
}


bool OsmAndAtlasWorker::setActiveObfMaps(const QStringList& obfFiles, QString& errorMessage)
{
    try {
        return invoke<bool>([this, obfFiles, &errorMessage]() {
            return _service->setActiveObfMaps(obfFiles, errorMessage);
        });
    } catch (const std::exception& exception) {
        errorMessage = QString::fromUtf8(exception.what());
        return false;
    }
}

bool OsmAndAtlasWorker::setActiveObfMap(const QString& obfFile, QString& errorMessage)
{
    return setActiveObfMaps(QStringList{ obfFile }, errorMessage);
}

bool OsmAndAtlasWorker::setRenderMode(OsmAndAtlasRenderMode mode, QString& errorMessage)
{
    try {
        return invoke<bool>([this, mode, &errorMessage]() {
            return _service->setRenderMode(mode, errorMessage);
        });
    } catch (const std::exception& exception) {
        errorMessage = QString::fromUtf8(exception.what());
        return false;
    }
}

OsmAndAtlasWorker::RenderResult OsmAndAtlasWorker::render(
    double longitude, double latitude, double zoom, int timeoutMs, double detailZoom,
    int outputWidth, int outputHeight)
{
    RenderResult result;
    try {
        result.success = invoke<bool>([this, &result, longitude, latitude, zoom, timeoutMs, detailZoom, outputWidth, outputHeight]() {
            return _service->render(longitude, latitude, zoom, result.rgba,
                result.width, result.height, result.stride, result.errorMessage,
                result.alphaDiagnostics, timeoutMs, detailZoom, outputWidth, outputHeight);
        });
    } catch (const std::exception& exception) {
        result.errorMessage = QString::fromUtf8(exception.what());
    }
    return result;
}

void OsmAndAtlasWorker::shutdownRenderer()
{
    if (!_service || !_started || !_thread.joinable())
        return;

    _shutdownStage.store(1, std::memory_order_release);
    try {
        invoke<void>([this]() {
            _shutdownStage.store(2, std::memory_order_release);
            _service->shutdown();
            _shutdownStage.store(3, std::memory_order_release);
        });
    } catch (...) {
        _shutdownStage.store(-1, std::memory_order_release);
    }
    {
        std::lock_guard<std::mutex> lock(_queueMutex);
        _stopping = true;
    }
    _shutdownStage.store(4, std::memory_order_release);
    _queueCondition.notify_one();
    _thread.join();
    _started = false;
    _shutdownStage.store(5, std::memory_order_release);
}

int OsmAndAtlasWorker::shutdownStage() const
{
    return _shutdownStage.load(std::memory_order_acquire);
}

int OsmAndAtlasWorker::serviceShutdownStage() const
{
    return _service ? _service->shutdownStage() : -1;
}

int OsmAndAtlasWorker::runStage() const
{
    return _runStage.load(std::memory_order_acquire);
}

int OsmAndAtlasWorker::entryStage() const
{
    return _entryStage.load(std::memory_order_acquire);
}

std::size_t OsmAndAtlasWorker::queuedTaskCount() const
{
    std::lock_guard<std::mutex> lock(_queueMutex);
    return _tasks.size();
}

int OsmAndAtlasWorker::nativeThreadWaitState()
{
    if (!_thread.joinable())
        return -1;
    const auto result = WaitForSingleObject(_thread.native_handle(), 0);
    if (result == WAIT_OBJECT_0)
        return 0;
    if (result == WAIT_TIMEOUT)
        return 1;
    return 2;
}

unsigned long OsmAndAtlasWorker::nativeThreadExitCode()
{
    if (!_thread.joinable())
        return 0;
    DWORD exitCode = STILL_ACTIVE;
    if (!GetExitCodeThread(_thread.native_handle(), &exitCode))
        return GetLastError();
    return exitCode;
}

unsigned long OsmAndAtlasWorker::nativeThreadId()
{
    return _thread.joinable() ? static_cast<unsigned long>(_thread.get_id() == std::thread::id{} ? 0 : GetThreadId(_thread.native_handle())) : 0;
}

void OsmAndAtlasWorker::shutdown()
{
    if (!_service && !_coreRuntimeAcquired)
        return;
    if (_service && _started && _thread.joinable())
        shutdownRenderer();
    QString ignored;
    destroySurface(ignored);
    _service.reset();
}

void OsmAndAtlasWorker::run()
{
    _runStage.store(1, std::memory_order_release);
    for (;;) {
        std::function<void()> task;
        {
            std::unique_lock<std::mutex> lock(_queueMutex);
            _runStage.store(2, std::memory_order_release);
            _queueCondition.wait(lock, [this]() { return _stopping || !_tasks.empty(); });
            if (_tasks.empty() && _stopping) {
                _runStage.store(6, std::memory_order_release);
                return;
            }
            task = std::move(_tasks.front());
            _tasks.pop();
            _runStage.store(3, std::memory_order_release);
        }
        task();
        _runStage.store(4, std::memory_order_release);
    }
}
