import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { v2 as cloudinary } from 'cloudinary';

@Injectable()
export class CloudinaryService {
  constructor(private readonly config: ConfigService) {
    cloudinary.config({
      cloud_name: this.config.getOrThrow('CLOUDINARY_CLOUD_NAME'),
      api_key: this.config.getOrThrow('CLOUDINARY_API_KEY'),
      api_secret: this.config.getOrThrow('CLOUDINARY_API_SECRET'),
    });
  }

  delete(url: string): Promise<void> {
    const match = url.match(/\/upload\/(?:v\d+\/)?(.+)\.[^.]+$/);
    if (!match) return Promise.resolve();
    const publicId = match[1];
    return new Promise((resolve, reject) => {
      void cloudinary.uploader.destroy(publicId, (error) => {
        if (error) return reject(new Error(error.message));
        resolve();
      });
    });
  }

  upload(
    buffer: Buffer,
    options: {
      folder: string;
      public_id?: string;
      overwrite?: boolean;
      transformation?: object[];
    },
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      cloudinary.uploader
        .upload_stream(
          {
            folder: options.folder,
            public_id: options.public_id,
            overwrite: options.overwrite ?? false,
            unique_filename: false,
            invalidate: options.overwrite ?? false,
            transformation: options.transformation,
          },
          (error, result) => {
            if (error) return reject(new Error(error.message));
            if (!result) return reject(new Error('Upload failed'));
            resolve(result.secure_url);
          },
        )
        .end(buffer);
    });
  }
}
