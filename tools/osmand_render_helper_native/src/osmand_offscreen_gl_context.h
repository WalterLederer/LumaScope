#pragma once

#include <memory>

#include <QByteArray>
#include <QString>

class OsmAndOffscreenGlContext final
{
public:
    OsmAndOffscreenGlContext();
    ~OsmAndOffscreenGlContext();

    OsmAndOffscreenGlContext(const OsmAndOffscreenGlContext&) = delete;
    OsmAndOffscreenGlContext& operator=(const OsmAndOffscreenGlContext&) = delete;

    // QOffscreenSurface must be created and destroyed on the QGuiApplication thread.
    // The OpenGL context may then be created and used on its dedicated worker thread.
    bool createSurface(QString& errorMessage);
    bool initializeContext(int width, int height, QString& errorMessage);
    bool destroyContext(QString& errorMessage);
    bool destroySurface(QString& errorMessage);
    bool hasSurface() const;

    // Convenience path for single-threaded callers and existing native test tools.
    bool initialize(int width, int height, QString& errorMessage);

    bool makeCurrent(QString& errorMessage);
    void doneCurrent();
    bool resizeFramebuffer(int width, int height, QString& errorMessage);
    bool bindFramebuffer(QString& errorMessage);
    void releaseFramebuffer();
    bool readRgba(QByteArray& pixels, int& width, int& height, int& stride, QString& errorMessage) const;

    bool isInitialized() const;
    QString openGlVendor() const;
    QString openGlRenderer() const;
    QString openGlVersion() const;

private:
    class Impl;
    std::unique_ptr<Impl> _impl;
};
