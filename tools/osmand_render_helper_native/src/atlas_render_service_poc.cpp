#include "osmand_atlas_render_service.h"

#include <QGuiApplication>
#include <QImage>
#include <QTextStream>

namespace
{
bool saveFrame(const QByteArray& rgba, int width, int height, int stride, const QString& path)
{
    const QImage image(reinterpret_cast<const uchar*>(rgba.constData()),
        width, height, stride, QImage::Format_RGBA8888);
    return image.copy().save(path, "PNG");
}
}

int main(int argc, char** argv)
{
    QGuiApplication app(argc, argv);
    QTextStream out(stdout);
    QTextStream err(stderr);

    if (argc != 10)
    {
        err << "Usage: osmand_atlas_render_service_poc <obf> <resources-root> <style-file> "
               "<output-1.png> <output-2.png> <longitude-1> <latitude-1> <longitude-2> <latitude-2>\n";
        return 2;
    }

    const QString obf = QString::fromLocal8Bit(argv[1]);
    const QString resourcesRoot = QString::fromLocal8Bit(argv[2]);
    const QString styleFile = QString::fromLocal8Bit(argv[3]);
    const QString output1 = QString::fromLocal8Bit(argv[4]);
    const QString output2 = QString::fromLocal8Bit(argv[5]);
    const double longitude1 = QString::fromLocal8Bit(argv[6]).toDouble();
    const double latitude1 = QString::fromLocal8Bit(argv[7]).toDouble();
    const double longitude2 = QString::fromLocal8Bit(argv[8]).toDouble();
    const double latitude2 = QString::fromLocal8Bit(argv[9]).toDouble();

    OsmAndAtlasRenderService service;
    QString error;
    if (!service.initialize(resourcesRoot, styleFile, {obf}, 1280, 960, error))
    {
        err << "Initialize failed: " << error << "\n";
        return 1;
    }

    for (int index = 0; index < 2; ++index)
    {
        QByteArray rgba;
        int width = 0;
        int height = 0;
        int stride = 0;
        const double longitude = index == 0 ? longitude1 : longitude2;
        const double latitude = index == 0 ? latitude1 : latitude2;
        const QString output = index == 0 ? output1 : output2;

        if (!service.render(longitude, latitude, 13.0, rgba, width, height, stride, error))
        {
            err << "Render " << (index + 1) << " failed: " << error << "\n";
            service.shutdown();
            return 1;
        }
        if (!saveFrame(rgba, width, height, stride, output))
        {
            err << "Could not save frame: " << output << "\n";
            service.shutdown();
            return 1;
        }
        out << "Render " << (index + 1) << ": " << width << "x" << height
            << ", stride=" << stride << ", bytes=" << rgba.size()
            << ", output=" << output << "\n";
        out.flush();
    }

    service.shutdown();
    out << "Service shutdown: ok\n";
    return 0;
}
