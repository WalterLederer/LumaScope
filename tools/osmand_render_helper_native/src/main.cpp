#include "osmand_core_runtime.h"
#include "osmand_render_service.h"
#include "osmand_hillshade_service.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <memory>
#include <string>

#include <QByteArray>

#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLocale>
#include <QStringList>
#include <QXmlStreamReader>

#include <SkBitmap.h>
#include <SkCanvas.h>
#include <SkData.h>
#include <SkEncodedImageFormat.h>
#include <SkRect.h>

#include <OsmAndCore.h>
#include <OsmAndCore/Logging.h>
#include <OsmAndCore/SimpleQueryController.h>
#include <OsmAndCore/Data/MapObject.h>
#include <OsmAndCore/Map/MapRasterizer.h>
#include <OsmAndCore/Map/MapPrimitivesProvider.h>
#include <OsmAndCore/Map/MapPresentationEnvironment.h>
#include <OsmAndCore/Map/MapPrimitiviser.h>
#include <OsmAndCore/Map/ObfMapObjectsProvider.h>
#include <OsmAndCore/Map/MapStylesCollection.h>
#include <OsmAndCore/ObfsCollection.h>
#include <OsmAndCore/Utilities.h>
#include <OsmAndCoreTools/EyePiece.h>

namespace
{
constexpr double kDefaultMinZoom = 2.0;
constexpr double kDefaultMaxZoom = 19.0;

QJsonObject makeErrorResponse(const QString& message)
{
    return QJsonObject{
        {QStringLiteral("status"), QStringLiteral("error")},
        {QStringLiteral("message"), message},
    };
}

QJsonObject makeOkResponse()
{
    return QJsonObject{
        {QStringLiteral("status"), QStringLiteral("ok")},
    };
}



void appendLittleEndian(QByteArray& buffer, quint64 value, int byteCount)
{
    for (int index = 0; index < byteCount; ++index)
        buffer.append(static_cast<char>((value >> (index * 8)) & 0xff));
}

void writeBinaryRenderResponse(quint32 requestId, quint32 status, quint32 width,
    quint32 height, quint32 stride, quint32 pixelFormat, const QByteArray& payload)
{
    QByteArray header;
    header.reserve(40);
    header.append("OSMR", 4);
    appendLittleEndian(header, 1, 2);
    appendLittleEndian(header, 40, 2);
    appendLittleEndian(header, status, 4);
    appendLittleEndian(header, requestId, 4);
    appendLittleEndian(header, width, 4);
    appendLittleEndian(header, height, 4);
    appendLittleEndian(header, stride, 4);
    appendLittleEndian(header, pixelFormat, 4);
    appendLittleEndian(header, static_cast<quint64>(payload.size()), 8);
    std::cout.write(header.constData(), header.size());
    if (!payload.isEmpty()) std::cout.write(payload.constData(), payload.size());
    std::cout.flush();
}

QJsonObject handleInitCommand(const QJsonObject& command, OsmAndRenderService& session)
{
    QString errorMessage;
    QStringList obfPaths;
    const auto obfPathsValue = command.value(QStringLiteral("obf_paths"));
    if (obfPathsValue.isArray())
    {
        for (const auto& value : obfPathsValue.toArray())
        {
            if (value.isString() && !value.toString().trimmed().isEmpty())
                obfPaths.append(value.toString());
        }
    }
    else
    {
        const auto legacyPath = command.value(QStringLiteral("obf_path")).toString();
        if (!legacyPath.isEmpty())
            obfPaths.append(legacyPath);
    }
    const auto resourcesRoot = command.value(QStringLiteral("resources_root")).toString();
    const auto stylePath = command.value(QStringLiteral("style_path")).toString();
    const auto nightMode = command.value(QStringLiteral("night_mode")).toBool(false);

    if (!session.initialize(obfPaths, resourcesRoot, stylePath, nightMode, errorMessage))
        return makeErrorResponse(errorMessage);

    auto response = makeOkResponse();
    response.insert(QStringLiteral("min_zoom"), kDefaultMinZoom);
    response.insert(QStringLiteral("max_zoom"), kDefaultMaxZoom);
    response.insert(QStringLiteral("provides_place_labels"), false);
    response.insert(QStringLiteral("tile_kind"), QStringLiteral("raster"));
    return response;
}

QJsonObject handleRenderCommand(const QJsonObject& command, OsmAndRenderService& session)
{
    QString errorMessage;
    const auto z = command.value(QStringLiteral("z")).toInt(-1);
    const auto x = command.value(QStringLiteral("x")).toInt();
    const auto y = command.value(QStringLiteral("y")).toInt();
    const auto deviceScale = command.value(QStringLiteral("device_scale")).toDouble(1.0);
    const auto outputPath = command.value(QStringLiteral("output_path")).toString();

    if (!session.renderTile(z, x, y, deviceScale, outputPath, errorMessage))
        return makeErrorResponse(errorMessage);

    return makeOkResponse();
}



void writeBinaryHillshadeResponse(quint32 requestId, quint32 status, const QByteArray& payload)
{
    QByteArray header;
    header.reserve(24);
    header.append("OSMH", 4);
    appendLittleEndian(header, 1, 2);
    appendLittleEndian(header, 24, 2);
    appendLittleEndian(header, status, 4);
    appendLittleEndian(header, requestId, 4);
    appendLittleEndian(header, static_cast<quint64>(payload.size()), 8);
    std::cout.write(header.constData(), header.size());
    if (!payload.isEmpty())
        std::cout.write(payload.constData(), payload.size());
    std::cout.flush();
}

QJsonObject dispatchCommand(const QJsonObject& command, OsmAndRenderService& session, bool& shouldExit)
{
    shouldExit = false;

    const auto commandName = command.value(QStringLiteral("command")).toString();
    if (commandName == QLatin1String("init"))
        return handleInitCommand(command, session);
    if (commandName == QLatin1String("render"))
        return handleRenderCommand(command, session);
    if (commandName == QLatin1String("shutdown"))
    {
        session.shutdown();
        shouldExit = true;
        return makeOkResponse();
    }

    return makeErrorResponse(QStringLiteral("unknown command: %1").arg(commandName));
}

int runOneShotRender(const QStringList& arguments)
{
    if (arguments.size() != 9 && arguments.size() != 10)
    {
        std::cerr << "usage: osmand_render_helper --render-tile <obf> <resources> <style> <z> <x> <y> <output> [deviceScale]" << std::endl;
        return 2;
    }

    bool ok = false;
    const auto z = arguments.at(5).toInt(&ok);
    if (!ok)
    {
        std::cerr << "invalid z value" << std::endl;
        return 2;
    }
    const auto x = arguments.at(6).toInt(&ok);
    if (!ok)
    {
        std::cerr << "invalid x value" << std::endl;
        return 2;
    }
    const auto y = arguments.at(7).toInt(&ok);
    if (!ok)
    {
        std::cerr << "invalid y value" << std::endl;
        return 2;
    }

    double deviceScale = 1.0;
    if (arguments.size() == 10)
    {
        deviceScale = arguments.at(9).toDouble(&ok);
        if (!ok)
        {
            std::cerr << "invalid deviceScale value" << std::endl;
            return 2;
        }
    }

    OsmAndRenderService session;
    QString errorMessage;
    if (!session.initialize(
        QStringList{arguments.at(2)},
        arguments.at(3),
        arguments.at(4),
        false,
        errorMessage))
    {
        std::cerr << errorMessage.toUtf8().constData() << std::endl;
        return 1;
    }

    if (!session.renderTile(
        z,
        x,
        y,
        deviceScale,
        arguments.at(8),
        errorMessage))
    {
        std::cerr << errorMessage.toUtf8().constData() << std::endl;
        session.shutdown();
        return 1;
    }

    session.shutdown();
    return 0;
}


int runOneShotHillshadeTile(const QStringList& arguments)
{
    if (arguments.size() != 7) {
        std::cerr << "usage: osmand_render_helper --read-hillshade-tile <database> <z> <x> <y> <output.png>" << std::endl;
        return 2;
    }

    bool ok = false;
    const auto z = arguments.at(3).toInt(&ok);
    if (!ok) { std::cerr << "invalid z value" << std::endl; return 2; }
    const auto x = arguments.at(4).toInt(&ok);
    if (!ok) { std::cerr << "invalid x value" << std::endl; return 2; }
    const auto y = arguments.at(5).toInt(&ok);
    if (!ok) { std::cerr << "invalid y value" << std::endl; return 2; }

    QByteArray pngData;
    QString errorMessage;
    if (!OsmAndHillshadeService::readTilePng(arguments.at(2), z, x, y, 0, pngData, errorMessage)) {
        std::cerr << errorMessage.toUtf8().constData() << std::endl;
        return 1;
    }

    QFile outputFile(arguments.at(6));
    if (!outputFile.open(QIODevice::WriteOnly | QIODevice::Truncate)
        || outputFile.write(pngData) != pngData.size()) {
        std::cerr << "failed to write Hillshade PNG: " << arguments.at(6).toUtf8().constData() << std::endl;
        return 1;
    }
    return 0;
}

int runOneShotCaptionDump(const QStringList& arguments)
{
    if (arguments.size() != 8 && arguments.size() != 9)
    {
        std::cerr << "usage: osmand_render_helper --dump-captions <obf> <resources> <style> <z> <x> <y> [limit]" << std::endl;
        return 2;
    }

    bool ok = false;
    const auto z = arguments.at(5).toInt(&ok);
    if (!ok)
    {
        std::cerr << "invalid z value" << std::endl;
        return 2;
    }
    const auto x = arguments.at(6).toInt(&ok);
    if (!ok)
    {
        std::cerr << "invalid x value" << std::endl;
        return 2;
    }
    const auto y = arguments.at(7).toInt(&ok);
    if (!ok)
    {
        std::cerr << "invalid y value" << std::endl;
        return 2;
    }

    int limit = 30;
    if (arguments.size() == 9)
    {
        limit = arguments.at(8).toInt(&ok);
        if (!ok)
        {
            std::cerr << "invalid limit value" << std::endl;
            return 2;
        }
    }

    OsmAndRenderService session;
    QString errorMessage;
    if (!session.initialize(
        QStringList{arguments.at(2)},
        arguments.at(3),
        arguments.at(4),
        false,
        errorMessage))
    {
        std::cerr << errorMessage.toUtf8().constData() << std::endl;
        return 1;
    }

    if (!session.dumpTileCaptions(
        z,
        x,
        y,
        limit,
        errorMessage))
    {
        std::cerr << errorMessage.toUtf8().constData() << std::endl;
        session.shutdown();
        return 1;
    }

    session.shutdown();
    return 0;
}
}

#include <QCoreApplication>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

int main(int argc, char** argv)
{
    QCoreApplication app(argc, argv);
#ifdef _WIN32
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    OsmAnd::Logger::get()->setSeverityLevelThreshold(static_cast<OsmAnd::LogSeverityLevel>(999));
    const auto arguments = app.arguments();

    if (arguments.size() > 1)
    {
        const auto command = arguments.at(1);
        if (command == QLatin1String("--render-tile"))
            return runOneShotRender(arguments);
        if (command == QLatin1String("--dump-captions"))
            return runOneShotCaptionDump(arguments);
        if (command == QLatin1String("--read-hillshade-tile"))
            return runOneShotHillshadeTile(arguments);

        std::cerr << "unknown command line mode: " << command.toUtf8().constData() << std::endl;
        return 2;
    }

    OsmAndRenderService session;
    std::string rawLine;

    while (std::getline(std::cin, rawLine))
    {
        const auto line = QByteArray::fromStdString(rawLine);
        if (line.trimmed().isEmpty())
            continue;

        QJsonParseError parseError;
        const auto document = QJsonDocument::fromJson(line, &parseError);
        QJsonObject response;
        bool shouldExit = false;
        if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
            response = makeErrorResponse(QStringLiteral("invalid JSON request"));
            std::cout << QJsonDocument(response).toJson(QJsonDocument::Compact).constData() << std::endl;
            continue;
        }
        const auto command = document.object();
        if (command.value(QStringLiteral("command")).toString() == QLatin1String("hillshade_tile")) {
            const auto requestId = static_cast<quint32>(command.value(QStringLiteral("request_id")).toVariant().toULongLong());
            QByteArray pngData;
            QString errorMessage;
            const auto ok = OsmAndHillshadeService::readTilePng(
                command.value(QStringLiteral("database_path")).toString(),
                command.value(QStringLiteral("z")).toInt(-1),
                command.value(QStringLiteral("x")).toInt(),
                command.value(QStringLiteral("y")).toInt(),
                command.value(QStringLiteral("s")).toInt(0),
                pngData, errorMessage);
            const auto payload = ok ? pngData : errorMessage.toUtf8();
            writeBinaryHillshadeResponse(requestId, ok ? 0u : 1u, payload);
            continue;
        }
        if (command.value(QStringLiteral("command")).toString() == QLatin1String("render")) {
            const auto requestId = static_cast<quint32>(command.value(QStringLiteral("request_id")).toVariant().toULongLong());
            QByteArray pixels;
            int width = 0, height = 0, stride = 0;
            QString errorMessage;
            const auto ok = session.renderTileRgba(
                command.value(QStringLiteral("z")).toInt(-1),
                command.value(QStringLiteral("x")).toInt(),
                command.value(QStringLiteral("y")).toInt(),
                command.value(QStringLiteral("device_scale")).toDouble(1.0),
                pixels, width, height, stride, errorMessage);
            const auto payload = ok ? pixels : errorMessage.toUtf8();
            writeBinaryRenderResponse(requestId, ok ? 0u : 1u,
                ok ? static_cast<quint32>(width) : 0u,
                ok ? static_cast<quint32>(height) : 0u,
                ok ? static_cast<quint32>(stride) : 0u,
                ok ? 1u : 0u, payload);
            continue;
        }
        response = dispatchCommand(command, session, shouldExit);
        std::cout << QJsonDocument(response).toJson(QJsonDocument::Compact).constData() << std::endl;
        if (shouldExit) break;
    }

    session.shutdown();
    return 0;
}

