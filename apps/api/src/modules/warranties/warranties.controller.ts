import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  createWarrantyMessageSchema,
  createWarrantyResolutionSchema,
  createWarrantySchema,
  createWarrantyStageSchema,
  listWarrantiesQuerySchema,
  updateWarrantyFileTagSchema,
  updateWarrantySchema,
  warrantyStatusChangeSchema,
  type CreateWarrantyMessageInput,
  type CreateWarrantyResolutionInput,
  type CreateWarrantyStageInput,
  type ListWarrantiesQuery,
  type MentionItem,
  type UpdateWarrantyFileTagInput,
  type WarrantyAlegraCatalog,
  type WarrantyCustomer,
  type WarrantyCustomerInvoices,
  type WarrantyDetail,
  type WarrantyFacets,
  type WarrantyInput,
  type WarrantyListResponse,
  type WarrantyMessage,
  type WarrantyResolutionOption,
  type WarrantySerialCheck,
  type WarrantyStageOption,
  type WarrantySuggestions,
} from '@smartlogistica/shared';
import type { z } from 'zod';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { parseIdList } from '../../common/parse-id-list';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/authenticated-request';
import { WarrantiesService } from './warranties.service';
import { WarrantyLookupService } from './warranty-lookup.service';

/**
 * Tope por archivo. Un video de recepcion grabado con el celular pesa facil
 * 60-120 MB; el archivo se guarda en memoria solo mientras se sube a R2.
 */
const ATTACHMENT_MAX_BYTES = 150 * 1024 * 1024;

interface UploadedFileLike {
  buffer: Buffer;
  mimetype: string;
  originalname?: string;
}

/** GARANTIAS: todo el equipo las ve y las trabaja. */
@Controller('warranties')
export class WarrantiesController {
  constructor(
    private readonly warranties: WarrantiesService,
    private readonly lookup: WarrantyLookupService,
  ) {}

  @Get()
  async list(
    @Query(new ZodValidationPipe(listWarrantiesQuerySchema)) query: ListWarrantiesQuery,
  ): Promise<WarrantyListResponse> {
    return this.warranties.list(query);
  }

  // Rutas literales ANTES de ':id' (si no, Express toma "suggestions" por id).
  @Get('suggestions')
  async suggestions(): Promise<WarrantySuggestions> {
    return this.warranties.suggestions();
  }

  /** Donde me mencionaron en conversaciones de garantias (pagina Menciones). */
  @Get('mentions')
  async mentions(@CurrentUser() user: AuthContext): Promise<MentionItem[]> {
    return this.warranties.mentionsFeed(user);
  }

  /** Opciones de los filtros de la lista (responsables, tiendas, proveedores...). */
  @Get('facets')
  async facets(): Promise<WarrantyFacets> {
    return this.warranties.facets();
  }

  /** Proveedores de Alegra y una tienda por empresa (para los seleccionables). */
  @Get('alegra-catalog')
  async alegraCatalog(): Promise<WarrantyAlegraCatalog> {
    return this.lookup.catalog();
  }

  /** Datos del cliente por su cedula/NIT (Alegra o una garantia anterior). */
  @Get('customer-lookup')
  async customerLookup(@Query('document') document: string | undefined): Promise<WarrantyCustomer> {
    return this.lookup.customer(typeof document === 'string' ? document.slice(0, 30) : '');
  }

  /** "Traer facturas": las facturas del cliente en todas las empresas, con sus productos. */
  @Get('customer-invoices')
  async customerInvoices(
    @Query('document') document: string | undefined,
  ): Promise<WarrantyCustomerInvoices> {
    return this.lookup.invoices(typeof document === 'string' ? document.slice(0, 30) : '');
  }

  @Get('resolutions')
  async resolutions(): Promise<WarrantyResolutionOption[]> {
    return this.warranties.listResolutions();
  }

  /** "Agregar otro" motivo de cierre: queda para todos. */
  @Post('resolutions')
  @HttpCode(201)
  async addResolution(
    @Body(new ZodValidationPipe(createWarrantyResolutionSchema))
    body: CreateWarrantyResolutionInput,
    @CurrentUser() user: AuthContext,
  ): Promise<WarrantyResolutionOption> {
    return this.warranties.addResolution(body.label, user);
  }

  @Delete('resolutions/:optionId')
  @HttpCode(204)
  async removeResolution(
    @Param('optionId') optionId: string,
    @CurrentUser() user: AuthContext,
  ): Promise<void> {
    await this.warranties.removeResolution(optionId, user);
  }

  /** Estados del medio: "En proveedor" y los que agrego el equipo. */
  @Get('stages')
  async stages(): Promise<WarrantyStageOption[]> {
    return this.warranties.listStages();
  }

  /** "Agregar estado" ("En reparación"...): queda para todos. */
  @Post('stages')
  @HttpCode(201)
  async addStage(
    @Body(new ZodValidationPipe(createWarrantyStageSchema)) body: CreateWarrantyStageInput,
    @CurrentUser() user: AuthContext,
  ): Promise<WarrantyStageOption> {
    return this.warranties.addStage(body.label, user);
  }

  @Delete('stages/:optionId')
  @HttpCode(204)
  async removeStage(
    @Param('optionId') optionId: string,
    @CurrentUser() user: AuthContext,
  ): Promise<void> {
    await this.warranties.removeStage(optionId, user);
  }

  /** ¿Ese IMEI/serial ya tiene garantia? (al escribirlo en el formulario). */
  @Get('serial-check')
  async serialCheck(
    @Query('serial') serial: string | undefined,
    @Query('exclude') exclude: string | undefined,
  ): Promise<WarrantySerialCheck> {
    return this.warranties.serialCheck(
      typeof serial === 'string' ? serial.slice(0, 60) : '',
      typeof exclude === 'string' && exclude ? exclude.slice(0, 40) : undefined,
    );
  }

  @Post()
  @HttpCode(201)
  async create(
    @Body(new ZodValidationPipe(createWarrantySchema)) body: WarrantyInput,
    @CurrentUser() user: AuthContext,
  ): Promise<WarrantyDetail> {
    return this.warranties.create(body, user);
  }

  @Get(':id')
  async detail(@Param('id') id: string): Promise<WarrantyDetail> {
    return this.warranties.detail(id);
  }

  @Patch(':id')
  async update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(updateWarrantySchema)) body: Partial<WarrantyInput>,
    @CurrentUser() user: AuthContext,
  ): Promise<WarrantyDetail> {
    return this.warranties.update(id, body, user);
  }

  /** Eliminarla del todo (solo administradores; queda la copia en Registros). */
  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id') id: string, @CurrentUser() user: AuthContext): Promise<void> {
    await this.warranties.remove(id, user);
  }

  @Post(':id/status')
  @HttpCode(200)
  async changeStatus(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(warrantyStatusChangeSchema))
    body: z.output<typeof warrantyStatusChangeSchema>,
    @CurrentUser() user: AuthContext,
  ): Promise<WarrantyDetail> {
    return this.warranties.changeStatus(id, body, user);
  }

  @Get(':id/messages')
  async messages(@Param('id') id: string): Promise<WarrantyMessage[]> {
    return this.warranties.listMessages(id);
  }

  @Post(':id/messages')
  @HttpCode(201)
  async postMessage(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(createWarrantyMessageSchema)) body: CreateWarrantyMessageInput,
    @CurrentUser() user: AuthContext,
  ): Promise<WarrantyMessage> {
    return this.warranties.postMessage(id, body, user);
  }

  /** Abri la conversacion: mis menciones de esta garantia quedan leidas. */
  @Post(':id/read')
  @HttpCode(200)
  async markRead(@Param('id') id: string, @CurrentUser() user: AuthContext): Promise<{ ok: true }> {
    return this.warranties.markRead(id, user);
  }

  /** Cambiar la etiqueta de un archivo ya enviado (queda en la actividad). */
  @Patch(':id/messages/:messageId/tag')
  async setFileTag(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body(new ZodValidationPipe(updateWarrantyFileTagSchema)) body: UpdateWarrantyFileTagInput,
    @CurrentUser() user: AuthContext,
  ): Promise<WarrantyMessage> {
    return this.warranties.setFileTag(id, messageId, body.tag, user);
  }

  /** Un archivo (campo `file`) con su `tag` (recepcion | proveedor | cierre) y pie opcional. */
  @Post(':id/attachments')
  @HttpCode(201)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: ATTACHMENT_MAX_BYTES } }))
  async attachment(
    @Param('id') id: string,
    @UploadedFile() file: UploadedFileLike | undefined,
    @Body('tag') tag: string | undefined,
    @Body('caption') caption: string | undefined,
    @Body('mentions') mentions: string | undefined,
    @Body('mentionAll') mentionAll: string | undefined,
    @Body('superMentions') superMentions: string | undefined,
    @CurrentUser() user: AuthContext,
  ): Promise<WarrantyMessage> {
    if (!file) throw new BadRequestException('No se recibió ningún archivo');
    return this.warranties.addAttachment(
      id,
      file,
      typeof tag === 'string' ? tag : undefined,
      typeof caption === 'string' ? caption : undefined,
      user,
      {
        // Multipart solo trae texto: las menciones viajan como JSON.
        mentions: parseIdList(mentions),
        mentionAll: mentionAll === 'true',
        superMentions: parseIdList(superMentions),
      },
    );
  }
}
