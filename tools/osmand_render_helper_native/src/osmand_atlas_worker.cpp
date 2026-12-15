#include "osmand_atlas_worker.h"

#include "osmand_atlas_render_service.h"

#include <exception>
#include <functional>
#include <stdexcept>

OsmAndAtlasWorker::OsmAndAtlasWorker()
    : _service(std::make_unique<OsmAndAtlasRenderService>())
{
    _thread = std::thread([this]() { run(); });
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
    if (!_service) {
        errorMessage.clear();
        return true;
    }
    if (!_service->destroySurface(errorMessage))
        return false;
    _service.reset();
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
    try {
        return invoke<bool>([this, resourcesRoot, styleFile, obfFiles, width, height, &errorMessage]() {
            return _service->initialize(resourcesRoot, styleFile, obfFiles, width, height, errorMessage);
        });
    } catch (const std::exception& exception) {
        errorMessage = QString::fromUtf8(exception.what());
        return false;
    }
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

OsmAndAtlasWorker::RenderResult OsmAndAtlasWorker::render(
    double longitude, double latitude, double zoom, int timeoutMs)
{
    RenderResult result;
    try {
        result.success = invoke<bool>([this, &result, longitude, latitude, zoom, timeoutMs]() {
            return _service->render(longitude, latitude, zoom, result.rgba,
                result.width, result.height, result.stride, result.errorMessage, timeoutMs);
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

    try {
        invoke<void>([this]() { _service->shutdown(); });
    } catch (...) {
    }
    {
        std::lock_guard<std::mutex> lock(_queueMutex);
        _stopping = true;
    }
    _queueCondition.notify_one();
    _thread.join();
    _started = false;
}

void OsmAndAtlasWorker::shutdown()
{
    if (!_service)
        return;
    shutdownRenderer();
    QString ignored;
    destroySurface(ignored);
    _service.reset();
}

void OsmAndAtlasWorker::run()
{
    for (;;) {
        std::function<void()> task;
        {
            std::unique_lock<std::mutex> lock(_queueMutex);
            _queueCondition.wait(lock, [this]() { return _stopping || !_tasks.empty(); });
            if (_tasks.empty() && _stopping)
                return;
            task = std::move(_tasks.front());
            _tasks.pop();
        }
        task();
    }
}
