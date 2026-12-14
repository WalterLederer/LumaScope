#pragma once

#include <OsmAndCore/QtExtensions.h>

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
